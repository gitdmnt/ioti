use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

use super::*;
use crate::testutil;

/// A Core with project #1 at a directory of its own.
fn setup() -> (Arc<Core>, tempfile::TempDir) {
    let (core, _llm, dir) = testutil::core(vec![], 200_000);
    let path = dir.path().join("repo");
    std::fs::create_dir_all(path.join("web")).unwrap();
    core.db
        .with(|c| {
            c.execute(
                "INSERT INTO projects(id, name, path, default_branch, created_at) VALUES (1, 'alpha', ?1, 'main', 0)",
                [path.to_string_lossy()],
            )?;
            Ok(())
        })
        .unwrap();
    (core, dir)
}

fn spec(name: &str, command: &str) -> Spec {
    Spec {
        name: name.into(),
        command: command.into(),
        ..Default::default()
    }
}

fn until(what: &str, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(10);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Put in a server's command (a spec of [`Trees::spec`]): opens a connection to the test, which every process the
/// command starts after it inherits.
const HOLD: &str = "exec 3<>/dev/tcp/127.0.0.1/$HOLD_PORT; ";

/// Tells whether any process of a server's tree is left, on every system: the connection of [`HOLD`] closes only
/// when the last process that holds it is gone.
struct Trees(TcpListener);

impl Trees {
    fn new() -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        Self(listener)
    }

    fn port(&self) -> String {
        self.0.local_addr().unwrap().port().to_string()
    }

    /// A spec whose command, holding [`HOLD`], connects here.
    fn spec(&self, name: &str, command: &str) -> Spec {
        let mut s = spec(name, command);
        s.env.insert("HOLD_PORT".into(), self.port());
        s
    }

    /// The tree of the server that connected next.
    fn accept(&self) -> Held {
        let mut held = None;
        until("the server's connection", || {
            held = self.0.accept().ok();
            held.is_some()
        });
        let (stream, _) = held.unwrap();
        stream.set_nonblocking(true).unwrap();
        Held(stream)
    }
}

struct Held(TcpStream);

impl Held {
    /// Whether any process of the tree is left: nothing to read yet, where the end of the connection reads as its
    /// end or as an error.
    fn alive(&self) -> bool {
        let mut byte = [0u8; 1];
        matches!((&self.0).read(&mut byte), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock)
    }
}

fn status(core: &Core, name: &str) -> Server {
    get(core, 1, name).unwrap().unwrap()
}

#[test]
fn configurations_are_saved_changed_and_deleted() {
    let (core, _dir) = setup();
    let mut s = spec(" web ", " bun run dev ");
    s.cwd = "web".into();
    s.env.insert("PORT".into(), "1420".into());
    s.port = Some(1420);
    let c = save(&core, 1, None, &s).unwrap();
    assert_eq!(
        (c.spec.name.as_str(), c.spec.command.as_str()),
        ("web", "bun run dev")
    );
    assert_eq!(configs(&core, Some(1)).unwrap(), vec![c.clone()]);
    let err = save(&core, 1, None, &spec("web", "x")).unwrap_err();
    assert!(format!("{err:#}").contains("already"), "{err:#}");
    assert!(save(&core, 1, None, &spec("", "x")).is_err());
    assert!(
        save(&core, 2, None, &spec("api", "x")).is_err(),
        "no project 2"
    );
    let mut bad = spec("api", "x");
    bad.env.insert("A=B".into(), "1".into());
    assert!(save(&core, 1, None, &bad).is_err());

    let c2 = save(&core, 1, Some(c.id), &spec("site", "vite")).unwrap();
    assert_eq!(c2.id, c.id);
    let listed = list(&core, None).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(
        (
            listed[0].spec.name.as_str(),
            listed[0].status,
            listed[0].config_id,
            listed[0].started_at
        ),
        ("site", Status::Stopped, Some(c.id), None)
    );
    delete(&core, c.id).unwrap();
    assert!(list(&core, None).unwrap().is_empty());
}

#[test]
fn start_logs_tails_refuses_twice_and_stops_the_tree() {
    let (core, _dir) = setup();
    let trees = Trees::new();
    let mut s = trees.spec(
        "web",
        &format!(
            "{HOLD}echo \"in $(basename \"$PWD\") $GREETING\"; echo oops >&2; sleep 300 & sleep 300; wait"
        ),
    );
    s.cwd = "web".into();
    s.env.insert("GREETING".into(), "hello".into());
    s.port = Some(5173);
    save(&core, 1, None, &s).unwrap();
    assert_eq!(
        tail(&core, 1, "web", 10).unwrap(),
        None,
        "no log before a start"
    );

    let Started::Started(started) = start(&core, 1, "web", None, Some(7), None).unwrap() else {
        panic!("not started")
    };
    assert_eq!(
        (started.status, started.started_by, started.spec.port),
        (Status::Running, Some(7), Some(5173))
    );
    until("the log", || {
        tail(&core, 1, "web", 10)
            .unwrap()
            .is_some_and(|t| t.contains("oops"))
    });
    assert_eq!(
        tail(&core, 1, "web", 10).unwrap().unwrap(),
        "in web hello\noops"
    );
    assert_eq!(tail(&core, 1, "web", 1).unwrap().unwrap(), "oops");

    // Not twice.
    let again = start(&core, 1, "web", None, None, None).unwrap();
    assert!(
        matches!(again, Started::Running(ref s) if s.started_by == Some(7)),
        "{again:?}"
    );
    let held = trees.accept();
    assert!(held.alive());

    assert!(stop(&core, 1, "web"));
    until("the background sleep to go with the tree", || !held.alive());
    assert_eq!(status(&core, "web").status, Status::Stopped);
    assert!(!stop(&core, 1, "web"), "not running any more");

    // A start again rewrites the log.
    save(
        &core,
        1,
        Some(configs(&core, Some(1)).unwrap()[0].id),
        &spec("web", "echo second; sleep 300"),
    )
    .unwrap();
    let s = restart(&core, 1, "web", None).unwrap();
    assert_eq!((s.status, s.started_by), (Status::Running, None));
    until("the new log", || {
        tail(&core, 1, "web", 10).unwrap().as_deref() == Some("second")
    });
    stop_all(&core);
}

#[test]
fn a_server_that_ends_by_itself_reads_exited_with_its_code() {
    let (core, _dir) = setup();
    save(&core, 1, None, &spec("bad", "echo bye; exit 3")).unwrap();
    start(&core, 1, "bad", None, None, None).unwrap();
    until("the end", || status(&core, "bad").status == Status::Exited);
    let s = status(&core, "bad");
    assert_eq!((s.exit_code, s.signal), (Some(3), None));
    assert_eq!(tail(&core, 1, "bad", 5).unwrap().unwrap(), "bye");

    save(&core, 1, None, &spec("killed", "kill -9 $$")).unwrap();
    start(&core, 1, "killed", None, None, None).unwrap();
    until("the end", || {
        status(&core, "killed").status == Status::Exited
    });
    let s = status(&core, "killed");
    // The signal, or a code that is no success on a system whose processes end with a code only.
    assert!(
        matches!((s.exit_code, s.signal), (None, Some(9)))
            || matches!((s.exit_code, s.signal), (Some(code), None) if code != 0),
        "{s:?}"
    );
}

#[test]
fn a_tree_that_ignores_the_request_to_end_is_killed() {
    let (core, _dir) = setup();
    let trees = Trees::new();
    // It writes down each request to end and goes on.
    let stubborn = trees.spec(
        "stubborn",
        &format!("trap 'echo asked' TERM; {HOLD}sleep 300 & while :; do sleep 1; done"),
    );
    save(&core, 1, None, &stubborn).unwrap();
    start(&core, 1, "stubborn", None, None, None).unwrap();
    let held = trees.accept();
    let t = Instant::now();
    assert!(stop(&core, 1, "stubborn"));
    // Where a tree can be asked to end (it then wrote so), it was given the time to do so.
    let asked = tail(&core, 1, "stubborn", 5)
        .unwrap()
        .is_some_and(|log| log.contains("asked"));
    assert!(!asked || t.elapsed() >= GRACE);
    until("the tree to go", || !held.alive());
    assert_eq!(status(&core, "stubborn").status, Status::Stopped);
}

#[test]
fn commands_of_the_moment_are_listed_and_named_apart_from_configured_ones() {
    let (core, _dir) = setup();
    save(&core, 1, None, &spec("web", "sleep 300")).unwrap();
    let err = start(&core, 1, "web", Some(&spec("", "sleep 1")), None, None).unwrap_err();
    assert!(format!("{err:#}").contains("configured"), "{err:#}");
    let err = start(&core, 1, "other", None, None, None).unwrap_err();
    assert!(format!("{err:#}").contains("configured: web"), "{err:#}");
    let mut adhoc = spec("", "echo adhoc; sleep 300");
    adhoc.cwd = "missing".into();
    assert!(
        start(&core, 1, "docs", Some(&adhoc), None, None).is_err(),
        "no such directory"
    );
    adhoc.cwd = String::new();
    start(&core, 1, "docs", Some(&adhoc), Some(3), None).unwrap();
    let all = list(&core, Some(1)).unwrap();
    let names: Vec<(&str, Option<i64>, Status)> = all
        .iter()
        .map(|s| (s.spec.name.as_str(), s.config_id.map(|_| 0), s.status))
        .collect();
    assert_eq!(names[0], ("web", Some(0), Status::Stopped));
    assert!(
        names.contains(&("docs", None, Status::Running)),
        "{names:?}"
    );
    // Started again by name alone, with the command it had.
    let s = restart(&core, 1, "docs", None).unwrap();
    assert_eq!(
        (s.spec.command.as_str(), s.status),
        ("echo adhoc; sleep 300", Status::Running)
    );
    stop_all(&core);
}

#[test]
fn stop_all_ends_every_tree() {
    let (core, _dir) = setup();
    let trees = Trees::new();
    let both = format!("{HOLD}sleep 300 & sleep 300");
    let held = ["a", "b"].map(|name| {
        save(&core, 1, None, &trees.spec(name, &both)).unwrap();
        start(&core, 1, name, None, None, None).unwrap();
        trees.accept()
    });
    assert!(held.iter().all(Held::alive));
    stop_all(&core);
    until("the trees to go", || held.iter().all(|h| !h.alive()));
    assert!(
        list(&core, None)
            .unwrap()
            .iter()
            .all(|s| s.status == Status::Stopped)
    );
}

#[test]
fn a_task_s_servers_go_with_its_worktree() {
    let (core, _dir) = setup();
    let trees = Trees::new();
    let adhoc = trees.spec("", &format!("{HOLD}sleep 300 & sleep 300"));
    start(&core, 1, "mine", Some(&adhoc), Some(3), Some(9)).unwrap();
    let mine = trees.accept();
    start(&core, 1, "other", Some(&adhoc), Some(3), Some(8)).unwrap();
    let other = trees.accept();
    // A restart by hand keeps it the task's.
    restart(&core, 1, "mine", None).unwrap();
    let mine_again = trees.accept();
    until("the tree of the first start to go", || !mine.alive());
    assert!(mine_again.alive());
    forget_task(&core, 9);
    until("the task's tree to go", || !mine_again.alive());
    until("the task's server to leave the list", || {
        get(&core, 1, "mine").unwrap().is_none()
    });
    assert!(other.alive());
    assert_eq!(status(&core, "other").status, Status::Running);
    stop_all(&core);
}

/// Run by `a_tree_ends_when_the_app_is_killed` as the app: starts a server whose command leaves children in its
/// tree, connected to the port in `DEV_SERVERS_TEST_APP`, and waits to be killed.
#[test]
#[ignore = "run by a_tree_ends_when_the_app_is_killed"]
fn app_holding_a_server() {
    let Ok(port) = std::env::var("DEV_SERVERS_TEST_APP") else {
        return;
    };
    let (core, _dir) = setup();
    let mut s = spec("web", &format!("{HOLD}sleep 300 & sleep 300"));
    s.env.insert("HOLD_PORT".into(), port);
    save(&core, 1, None, &s).unwrap();
    start(&core, 1, "web", None, None, None).unwrap();
    std::thread::sleep(Duration::from_secs(60));
}

#[test]
fn a_tree_ends_when_the_app_is_killed() {
    let trees = Trees::new();
    let mut app = process::command(std::env::current_exe().unwrap())
        .args([
            "dev_servers::tests::app_holding_a_server",
            "--exact",
            "--ignored",
        ])
        .env("DEV_SERVERS_TEST_APP", trees.port())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let held = trees.accept();
    assert!(held.alive());
    // No quit, no `stop_all`: only the tie of the tree to the app can end it.
    app.kill().unwrap();
    app.wait().unwrap();
    until("the tree to go", || !held.alive());
}
