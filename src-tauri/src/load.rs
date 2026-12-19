//! OWNER: StatsNotify. The stats view's load tab: what may hold many agents back when they run side by side. The
//! app's resident memory and the agent loops running (core's process samples), the tool calls running at once and
//! their memory (`tool_calls`), and the waits of the commands `command_limits` holds to so many runs
//! (`command_waits`, moved there from the file the shims of `crate::shim` append to). All of the app: no project or bot filter.

use std::collections::BTreeMap;

use ioti_core::Core;
use ioti_core::stats::{ToolSummary, process_samples, query, tool_runs, tool_summary};
use rusqlite::types::Value;
use serde::{Deserialize, Serialize};

/// One bucket of the time axis. Values are the largest the bucket saw, but `waits`, a sum.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct LoadPoint {
    /// Bucket start, unix ms (aligned to local time, as `stats::time_series`).
    pub ts: i64,
    /// The app's resident memory; None: no sample in the bucket.
    pub rss_bytes: Option<i64>,
    /// Message history of the agent loops running at one sample, summed; None: no sample.
    pub history_bytes: Option<i64>,
    /// The agent loops running at the bucket's sample with the most, by thread kind (`other` when unknown).
    pub agents: BTreeMap<String, i64>,
    /// Tool calls running at the same time.
    pub tools: i64,
    /// Milliseconds the runs that took their slot in the bucket waited, by command.
    pub waits: BTreeMap<String, i64>,
}

/// The runs of one command of `command_limits` over the range.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct WaitSummary {
    pub command: String,
    pub runs: i64,
    /// Runs that found no slot free.
    pub waited: i64,
    pub total_ms: i64,
    pub max_ms: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Load {
    /// Buckets with any data, oldest first.
    pub points: Vec<LoadPoint>,
    /// The app's resident memory at the latest sample of the range.
    pub rss_latest: Option<i64>,
    /// Agent loops running, averaged over the samples of the range.
    pub agents_avg: Option<f64>,
    /// Per tool, longest total time first (`ioti_core::stats::tool_summary`).
    pub tools: Vec<ToolSummary>,
    /// Per command, longest total wait first.
    pub waits: Vec<WaitSummary>,
}

/// The point of the bucket starting at `b`.
fn point(points: &mut BTreeMap<i64, LoadPoint>, b: i64) -> &mut LoadPoint {
    points.entry(b).or_insert_with(|| LoadPoint {
        ts: b,
        ..Default::default()
    })
}

/// The load from `from` (unix ms; None: everything) bucketed by `bucket_ms`.
pub fn load(core: &Core, from: Option<i64>, bucket_ms: i64) -> anyhow::Result<Load> {
    anyhow::ensure!(bucket_ms > 0, "bucket_ms must be positive");
    let since = from.unwrap_or(0);
    let offset = chrono::Local::now().offset().local_minus_utc() as i64 * 1000;
    let bucket = |ts: i64| (ts + offset).div_euclid(bucket_ms) * bucket_ms - offset;
    let mut points: BTreeMap<i64, LoadPoint> = BTreeMap::new();

    let samples = process_samples(core, since)?;
    for s in &samples {
        let p = point(&mut points, bucket(s.ts));
        p.rss_bytes = p.rss_bytes.max(Some(s.rss_bytes));
        let history = s.agents.iter().map(|a| a.history_bytes).sum::<i64>();
        p.history_bytes = p.history_bytes.max(Some(history));
        if s.agents.len() as i64 > p.agents.values().sum::<i64>() {
            p.agents.clear();
            for a in &s.agents {
                let kind = a.thread_kind.clone().unwrap_or_else(|| "other".into());
                *p.agents.entry(kind).or_default() += 1;
            }
        }
    }
    let rss_latest = samples.last().map(|s| s.rss_bytes);
    let agents_avg = (!samples.is_empty()).then(|| {
        samples.iter().map(|s| s.agents.len()).sum::<usize>() as f64 / samples.len() as f64
    });

    // Tool calls running at once: a sweep over their starts and ends, an end before a start at the same time.
    let mut events: Vec<(i64, i64)> = tool_runs(core, since)?
        .iter()
        .flat_map(|r| [(r.ts - r.duration_ms.max(0), 1), (r.ts, -1)])
        .collect();
    events.sort_unstable();
    let (mut running, mut last) = (0i64, None);
    for (t, delta) in events {
        if let Some(last) = last
            && running > 0
        {
            // Every bucket from the last event to this one had `running` calls.
            let mut b = bucket(last);
            while b <= bucket(t) {
                let p = point(&mut points, b);
                p.tools = p.tools.max(running);
                b += bucket_ms;
            }
        }
        running += delta;
        if running > 0 {
            let p = point(&mut points, bucket(t));
            p.tools = p.tools.max(running);
        }
        last = Some(t);
    }

    let waits: Vec<(i64, String, i64)> = query(
        core,
        "SELECT ts, command, wait_ms FROM command_waits WHERE ts >= ?1 ORDER BY ts",
        vec![Value::Integer(since)],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let mut summary: BTreeMap<String, WaitSummary> = BTreeMap::new();
    for (ts, command, ms) in waits {
        *point(&mut points, bucket(ts))
            .waits
            .entry(command.clone())
            .or_default() += ms;
        let s = summary.entry(command.clone()).or_insert(WaitSummary {
            command,
            runs: 0,
            waited: 0,
            total_ms: 0,
            max_ms: 0,
        });
        s.runs += 1;
        s.waited += i64::from(ms > 0);
        s.total_ms += ms;
        s.max_ms = s.max_ms.max(ms);
    }
    let mut waits: Vec<WaitSummary> = summary.into_values().collect();
    waits.sort_by(|a, b| b.total_ms.cmp(&a.total_ms).then(a.command.cmp(&b.command)));

    // A tool call that started before the range adds buckets before it.
    let first = bucket(since);
    Ok(Load {
        points: points.into_values().filter(|p| p.ts >= first).collect(),
        rss_latest,
        agents_avg,
        tools: tool_summary(core, since)?,
        waits,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ioti_core::stats::{ToolRecord, record_tool};

    const MIN: i64 = 60_000;

    fn tool(core: &Core, end: i64, ms: i64, peak: Option<u64>) {
        record_tool(
            core,
            &ToolRecord {
                request_id: None,
                thread_id: 1,
                tool: "bash",
                duration_ms: ms as u64,
                is_error: false,
                args_chars: 1,
                result_chars: 1,
                truncated: false,
                peak_rss_bytes: peak,
            },
        )
        .unwrap();
        core.db
            .with(|c| {
                c.execute(
                    "UPDATE tool_calls SET ts = ?1 WHERE id = (SELECT MAX(id) FROM tool_calls)",
                    [end],
                )?;
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn buckets_take_the_peaks_and_sum_the_waits() {
        let (core, _llm, _dir) = crate::testutil::core(vec![], 100_000);
        let day = 100 * 24 * 60 * MIN;
        let offset = chrono::Local::now().offset().local_minus_utc() as i64 * 1000;
        // A bucket start in local time, ten minutes long.
        let t0 = day - offset;
        let bucket = 10 * MIN;
        assert!(load(&core, Some(t0), bucket).unwrap() == Load::default());

        core.db
            .with(|c| {
                c.execute_batch(&format!(
                    "INSERT INTO process_samples(id, ts, rss_bytes) VALUES
                       (1, {a}, 100), (2, {b}, 300), (3, {c}, 200);
                     INSERT INTO agent_samples(sample_id, thread_id, history_bytes) VALUES
                       (1, 2, 10), (2, 2, 20), (2, 3, 5), (3, 3, 7);
                     INSERT INTO command_waits(ts, command, wait_ms) VALUES
                       ({a}, 'cargo', 0), ({b}, 'cargo', 4000), ({b}, 'cargo', 1000), ({c}, 'cargo', 2000),
                       ({b}, 'xcodebuild', 0);",
                    a = t0 + MIN,
                    b = t0 + 2 * MIN,
                    c = t0 + bucket + MIN,
                ))?;
                Ok(())
            })
            .unwrap();
        // Two calls overlap in the first bucket; one runs through the second and ends in the third.
        tool(&core, t0 + 3 * MIN, 2 * MIN, Some(500));
        tool(&core, t0 + 2 * MIN, MIN, None);
        tool(&core, t0 + 2 * bucket + MIN, bucket + 2 * MIN, Some(900));
        // Before the range: left out, but for the buckets a call running into the range fills.
        tool(&core, t0 - MIN, MIN, None);

        let l = load(&core, Some(t0), bucket).unwrap();
        let first = &l.points[0];
        assert_eq!(first.ts, t0);
        assert_eq!(
            (first.rss_bytes, first.history_bytes),
            (Some(300), Some(25))
        );
        assert_eq!(first.agents, BTreeMap::from([("other".into(), 2)]));
        assert_eq!(first.tools, 2);
        assert_eq!(
            first.waits,
            BTreeMap::from([("cargo".into(), 5000), ("xcodebuild".into(), 0)])
        );
        let second = &l.points[1];
        assert_eq!(second.ts, t0 + bucket);
        assert_eq!((second.rss_bytes, second.tools), (Some(200), 1));
        let third = &l.points[2];
        assert_eq!(
            (third.ts, third.rss_bytes, third.tools),
            (t0 + 2 * bucket, None, 1)
        );
        assert_eq!(l.points.len(), 3);
        assert_eq!(l.rss_latest, Some(200));
        assert_eq!(l.agents_avg, Some(4.0 / 3.0));
        assert_eq!(
            l.waits[0],
            WaitSummary {
                command: "cargo".into(),
                runs: 4,
                waited: 3,
                total_ms: 7000,
                max_ms: 4000,
            }
        );
        assert_eq!(l.waits[1].runs, 1);
        assert_eq!(l.tools[0].max_peak_rss_bytes, Some(900));
    }
}
