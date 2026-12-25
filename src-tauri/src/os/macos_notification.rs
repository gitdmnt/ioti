//! macOS notifications, delivered to `NSUserNotificationCenter` here rather than through the notification plugin.
//! The plugin (tauri-plugin-notification 2.8.1 over notify-rust and mac-notification-sys 0.6.15) gave each
//! notification whose click it reports a thread of its own, and that thread put a timer on the main thread that
//! asked the Notification Center for its `deliveredNotifications` every 0.5 s until the notification left it.
//! A notification nobody touched stays there, so with many of them the app and `usernoted` each kept about 40 %
//! of a core busy. (mac-notification-sys 0.6.16 shares one timer, but still keeps a thread per notification and
//! asks every 0.5 s while one is left.) Here a delivered notification costs nothing: the center calls
//! [`Delegate`] on the main thread when one is clicked, and nothing waits or asks.
//!
//! The notification is the one the plugin made: title, text, the default sound, no buttons, and the app's name
//! and icon through the same bundle identifier (`com.apple.Terminal` under `tauri dev`, whose binary has no
//! bundle of its own). A click opens its link and removes it from the Notification Center, as the plugin did.
//! `NSUserNotification` is deprecated but is what the plugin used: `UNUserNotificationCenter` needs a bundle.
#![allow(deprecated)]

use std::sync::OnceLock;

use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::{AnyObject, NSObject, ProtocolObject};
use objc2::{ClassType, MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_foundation::{
    NSDictionary, NSObjectProtocol, NSString, NSUUID, NSUserNotification,
    NSUserNotificationActivationType, NSUserNotificationCenter, NSUserNotificationCenterDelegate,
    NSUserNotificationDefaultSoundName,
};
use tauri::AppHandle;

/// The key of a notification's deep link in its `userInfo`.
const LINK: &str = "link";
/// The app, for the clicks [`Delegate`] hears.
static APP: OnceLock<AppHandle> = OnceLock::new();

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and `Delegate` does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "IotiNotificationDelegate"]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl NSUserNotificationCenterDelegate for Delegate {
        #[unsafe(method(userNotificationCenter:didActivateNotification:))]
        fn did_activate(
            &self,
            center: &NSUserNotificationCenter,
            notification: &NSUserNotification,
        ) {
            if notification.activationType() == NSUserNotificationActivationType::ContentsClicked
                && let (Some(app), Some(link)) = (APP.get(), link_of(notification))
            {
                crate::shell::open_link(app, &link);
            }
            center.removeDeliveredNotification(notification);
        }
    }
);

fn link_of(notification: &NSUserNotification) -> Option<String> {
    let link = notification
        .userInfo()?
        .objectForKey(&NSString::from_str(LINK))?;
    Some(link.downcast::<NSString>().ok()?.to_string())
}

/// The default center; None where the process has no bundle identifier.
fn center() -> Option<Retained<NSUserNotificationCenter>> {
    unsafe {
        msg_send![
            NSUserNotificationCenter::class(),
            defaultUserNotificationCenter
        ]
    }
}

/// The bundle identifier the notifications go under, as the plugin set it: mac-notification-sys makes the
/// process report it. Only the first call does anything.
fn set_application(app: &AppHandle) {
    let id = if tauri::is_dev() {
        "com.apple.Terminal"
    } else {
        &app.config().identifier
    };
    let _ = mac_notification_sys::set_application(id);
}

pub fn show(
    app: &AppHandle,
    title: &str,
    body: &str,
    link: Option<&str>,
    sound: bool,
) -> Result<(), String> {
    set_application(app);
    autoreleasepool(|_| {
        let center = center().ok_or("no notification center (no bundle identifier)")?;
        let n = NSUserNotification::new();
        n.setIdentifier(Some(&NSUUID::new().UUIDString()));
        n.setTitle(Some(&NSString::from_str(title)));
        n.setInformativeText(Some(&NSString::from_str(body)));
        n.setHasActionButton(false);
        if sound {
            n.setSoundName(Some(unsafe { NSUserNotificationDefaultSoundName }));
        }
        if let Some(link) = link {
            let (key, value) = (NSString::from_str(LINK), NSString::from_str(link));
            let value: &AnyObject = &value;
            let info = NSDictionary::<NSString, AnyObject>::from_slices(&[&*key], &[value]);
            // SAFETY: a string is a property list value.
            unsafe { n.setUserInfo(Some(&info)) };
        }
        center.deliverNotification(&n);
        Ok(())
    })
}

/// Makes [`Delegate`] the center's delegate. On the main thread, once.
pub fn setup(app: &AppHandle) {
    let _ = APP.set(app.clone());
    set_application(app);
    let (Some(mtm), Some(center)) = (MainThreadMarker::new(), center()) else {
        tracing::warn!("notification clicks: not on the main thread, or no notification center");
        return;
    };
    let delegate: Retained<Delegate> =
        unsafe { msg_send![super(mtm.alloc::<Delegate>().set_ivars(())), init] };
    unsafe { center.setDelegate(Some(ProtocolObject::from_ref(&*delegate))) };
    // The center does not retain its delegate: this one stays for as long as the app runs.
    std::mem::forget(delegate);
}
