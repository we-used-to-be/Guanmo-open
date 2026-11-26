use serde::{Deserialize, Serialize};

#[cfg(any(windows, test))]
const REMINDER_GROUP: &str = "guanmo-reminder";
#[cfg(any(windows, test))]
const APP_USER_MODEL_ID: &str = "com.guanmo.app";
#[cfg(windows)]
const APP_DISPLAY_NAME: &str = "观墨";
#[cfg(any(windows, test))]
const WINDOWS_EPOCH_OFFSET_MS: i64 = 11_644_473_600_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct ScheduleReadingReminderNotificationInput {
    id: i32,
    title: String,
    body: String,
    due_at_utc: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct ShowWindowsNotificationInput {
    title: String,
    body: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsNotificationStatus {
    supported: bool,
    registered: bool,
    error_code: Option<String>,
}

#[cfg(any(windows, test))]
fn validate_id(id: i32) -> Result<(), String> {
    if id <= 0 {
        return Err("notification_id_invalid".into());
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn validate_text(value: &str, max_chars: usize, error: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > max_chars
        || trimmed
            .chars()
            .any(|character| character.is_control() && !matches!(character, '\n' | '\r' | '\t'))
    {
        return Err(error.into());
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn windows_delivery_time(due_at_utc: i64, now_utc: i64) -> Result<i64, String> {
    if due_at_utc <= now_utc {
        return Err("reminder_due_time_invalid".into());
    }
    due_at_utc
        .checked_add(WINDOWS_EPOCH_OFFSET_MS)
        .and_then(|milliseconds| milliseconds.checked_mul(10_000))
        .ok_or_else(|| "reminder_due_time_overflow".into())
}

#[cfg(any(windows, test))]
fn escape_xml_text(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

#[cfg(any(windows, test))]
fn reminder_xml(title: &str, body: &str, icon_uri: Option<&str>) -> String {
    let icon = icon_uri.map_or_else(String::new, |uri| {
        format!(
            "<image placement=\"appLogoOverride\" src=\"{}\"/>",
            escape_xml_text(uri)
        )
    });
    format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text>{}</binding></visual></toast>",
        escape_xml_text(title),
        escape_xml_text(body),
        icon,
    )
}

#[cfg(any(windows, test))]
fn belongs_to_reminder_group(group: &str, id: &str, expected_id: Option<i32>) -> bool {
    if group != REMINDER_GROUP {
        return false;
    }
    let Ok(parsed_id) = id.parse::<i32>() else {
        return false;
    };
    parsed_id > 0 && expected_id.is_none_or(|expected| expected == parsed_id)
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};
    use windows::{
        core::HSTRING,
        Data::Xml::Dom::XmlDocument,
        Foundation::DateTime,
        UI::Notifications::{
            NotificationSetting, ScheduledToastNotification, ToastNotification,
            ToastNotificationManager, ToastNotifier,
        },
    };
    use windows_registry::CURRENT_USER;

    const REGISTRY_PATH: &str = r"Software\Classes\AppUserModelId\com.guanmo.app";
    const ICON: &[u8] = include_bytes!("../icons/128x128.png");

    fn icon_file_path() -> Option<std::path::PathBuf> {
        let directory = std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
            .join("com.guanmo.app")
            .join("notification-assets");
        std::fs::create_dir_all(&directory).ok()?;
        // 图标更新使用新的缓存文件名，已排程提醒仍可读取旧路径。
        let path = directory.join("icon-v5.png");
        if !path.exists() {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .ok()?;
            file.write_all(ICON).ok()?;
        }
        if std::fs::read(&path).ok()?.as_slice() != ICON {
            return None;
        }
        Some(path)
    }

    fn icon_uri() -> Option<String> {
        url::Url::from_file_path(icon_file_path()?)
            .ok()
            .map(Into::into)
    }

    pub fn ensure_registration() -> Result<(), String> {
        let key = CURRENT_USER
            .create(REGISTRY_PATH)
            .map_err(|_| "notification_registration_failed")?;
        key.set_expand_string("DisplayName", APP_DISPLAY_NAME)
            .map_err(|_| "notification_registration_failed")?;
        if key
            .values()
            .map_err(|_| "notification_registration_failed")?
            .any(|(name, _)| name == "IconUri")
        {
            key.remove_value("IconUri")
                .map_err(|_| "notification_registration_failed")?;
        }
        key.set_string("IconBackgroundColor", "0")
            .map_err(|_| "notification_registration_failed")?;
        Ok(())
    }

    fn now_utc_millis() -> Result<i64, String> {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "system_time_invalid")?
            .as_millis();
        i64::try_from(millis).map_err(|_| "system_time_overflow".into())
    }

    fn notifier(error_code: &str) -> Result<ToastNotifier, String> {
        ensure_registration()?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_USER_MODEL_ID))
            .map_err(|_| error_code.into())
    }

    pub fn show(input: ShowWindowsNotificationInput) -> Result<(), String> {
        validate_text(&input.title, 200, "notification_title_invalid")?;
        validate_text(&input.body, 2_000, "notification_body_invalid")?;
        let document = XmlDocument::new().map_err(|_| "notification_show_failed")?;
        document
            .LoadXml(&HSTRING::from(reminder_xml(
                &input.title,
                &input.body,
                icon_uri().as_deref(),
            )))
            .map_err(|_| "notification_show_failed".to_string())?;
        let notification = ToastNotification::CreateToastNotification(&document)
            .map_err(|_| "notification_show_failed".to_string())?;
        let notifier = notifier("notification_show_failed")?;
        if notifier
            .Setting()
            .map_err(|_| "notification_permission_status_failed".to_string())?
            != NotificationSetting::Enabled
        {
            return Err("notification_permission_denied".into());
        }
        notifier
            .Show(&notification)
            .map_err(|_| "notification_show_failed".to_string())
    }

    fn scheduled_notifications(
        notifier: &ToastNotifier,
        error_code: &str,
    ) -> Result<Vec<ScheduledToastNotification>, String> {
        let notifications = notifier
            .GetScheduledToastNotifications()
            .map_err(|_| error_code.to_string())?;
        let size = notifications.Size().map_err(|_| error_code.to_string())?;
        (0..size)
            .map(|index| {
                notifications
                    .GetAt(index)
                    .map_err(|_| error_code.to_string())
            })
            .collect()
    }

    fn notification_identity(
        notification: &ScheduledToastNotification,
        error_code: &str,
    ) -> Result<(String, String), String> {
        let group = notification
            .Group()
            .map_err(|_| error_code.to_string())?
            .to_string();
        let id = notification
            .Id()
            .map_err(|_| error_code.to_string())?
            .to_string();
        Ok((group, id))
    }

    pub fn schedule(input: ScheduleReadingReminderNotificationInput) -> Result<(), String> {
        validate_id(input.id)?;
        validate_text(&input.title, 200, "notification_title_invalid")?;
        validate_text(&input.body, 2_000, "notification_body_invalid")?;
        let delivery_time = windows_delivery_time(input.due_at_utc, now_utc_millis()?)?;
        let notifier = notifier("notification_schedule_failed")?;

        for notification in scheduled_notifications(&notifier, "notification_schedule_failed")? {
            let (group, id) = notification_identity(&notification, "notification_schedule_failed")?;
            if belongs_to_reminder_group(&group, &id, Some(input.id)) {
                notifier
                    .RemoveFromSchedule(&notification)
                    .map_err(|_| "notification_schedule_failed".to_string())?;
            }
        }

        let document = XmlDocument::new().map_err(|_| "notification_schedule_failed")?;
        document
            .LoadXml(&HSTRING::from(reminder_xml(
                &input.title,
                &input.body,
                icon_uri().as_deref(),
            )))
            .map_err(|_| "notification_schedule_failed".to_string())?;
        let notification = ScheduledToastNotification::CreateScheduledToastNotification(
            &document,
            DateTime {
                UniversalTime: delivery_time,
            },
        )
        .map_err(|_| "notification_schedule_failed".to_string())?;
        let id = HSTRING::from(input.id.to_string());
        notification
            .SetId(&id)
            .map_err(|_| "notification_schedule_failed".to_string())?;
        notification
            .SetTag(&id)
            .map_err(|_| "notification_schedule_failed".to_string())?;
        notification
            .SetGroup(&HSTRING::from(REMINDER_GROUP))
            .map_err(|_| "notification_schedule_failed".to_string())?;
        notifier
            .AddToSchedule(&notification)
            .map_err(|_| "notification_schedule_failed".to_string())
    }

    pub fn list() -> Result<Vec<i32>, String> {
        let notifier = notifier("notification_list_failed")?;
        let mut ids = Vec::new();
        for notification in scheduled_notifications(&notifier, "notification_list_failed")? {
            let (group, id) = notification_identity(&notification, "notification_list_failed")?;
            if belongs_to_reminder_group(&group, &id, None) {
                ids.push(id.parse().map_err(|_| "notification_list_failed")?);
            }
        }
        ids.sort_unstable();
        ids.dedup();
        Ok(ids)
    }

    pub fn cancel(id: i32) -> Result<(), String> {
        validate_id(id)?;
        let notifier = notifier("notification_cancel_failed")?;
        for notification in scheduled_notifications(&notifier, "notification_cancel_failed")? {
            let (group, notification_id) =
                notification_identity(&notification, "notification_cancel_failed")?;
            if belongs_to_reminder_group(&group, &notification_id, Some(id)) {
                notifier
                    .RemoveFromSchedule(&notification)
                    .map_err(|_| "notification_cancel_failed".to_string())?;
            }
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod platform {
    use super::{ScheduleReadingReminderNotificationInput, ShowWindowsNotificationInput};

    pub fn ensure_registration() -> Result<(), String> {
        Err("unsupported_platform".into())
    }

    pub fn show(_: ShowWindowsNotificationInput) -> Result<(), String> {
        Err("unsupported_platform".into())
    }

    pub fn schedule(_: ScheduleReadingReminderNotificationInput) -> Result<(), String> {
        Err("unsupported_platform".into())
    }

    pub fn list() -> Result<Vec<i32>, String> {
        Err("unsupported_platform".into())
    }

    pub fn cancel(_: i32) -> Result<(), String> {
        Err("unsupported_platform".into())
    }
}

pub fn ensure_windows_notification_registration() -> Result<(), String> {
    platform::ensure_registration()
}

#[tauri::command]
pub fn get_windows_notification_status() -> WindowsNotificationStatus {
    match platform::ensure_registration() {
        Ok(()) => WindowsNotificationStatus {
            supported: cfg!(windows),
            registered: true,
            error_code: None,
        },
        Err(error_code) => WindowsNotificationStatus {
            supported: cfg!(windows),
            registered: false,
            error_code: Some(error_code),
        },
    }
}

#[tauri::command]
pub fn show_windows_notification(input: ShowWindowsNotificationInput) -> Result<(), String> {
    platform::show(input)
}

#[tauri::command]
pub fn schedule_reading_reminder_notification(
    input: ScheduleReadingReminderNotificationInput,
) -> Result<(), String> {
    platform::schedule(input)
}

#[tauri::command]
pub fn list_pending_reading_reminder_notification_ids() -> Result<Vec<i32>, String> {
    platform::list()
}

#[tauri::command]
pub fn cancel_reading_reminder_notification(id: i32) -> Result<(), String> {
    platform::cancel(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_unix_milliseconds_to_windows_ticks() {
        assert_eq!(
            windows_delivery_time(1_700_000_000_000, 1_699_999_999_999),
            Ok(133_444_736_000_000_000)
        );
        assert_eq!(
            windows_delivery_time(1_700_000_000_000, 1_700_000_000_000),
            Err("reminder_due_time_invalid".into())
        );
        assert_eq!(
            windows_delivery_time(i64::MAX, 0),
            Err("reminder_due_time_overflow".into())
        );
    }

    #[test]
    fn escapes_untrusted_notification_text() {
        assert_eq!(
            reminder_xml("A < B & C", "</text><text>injected", None),
            "<toast><visual><binding template=\"ToastGeneric\"><text>A &lt; B &amp; C</text><text>&lt;/text&gt;&lt;text&gt;injected</text></binding></visual></toast>"
        );
        assert!(reminder_xml("title", "body", Some("file:///C:/a&b.png"))
            .contains("<image placement=\"appLogoOverride\" src=\"file:///C:/a&amp;b.png\"/>"));
    }

    #[test]
    fn validates_ids_and_bounded_nonempty_text() {
        assert_eq!(validate_id(0), Err("notification_id_invalid".into()));
        assert_eq!(validate_text("  ", 200, "invalid"), Err("invalid".into()));
        assert!(validate_text("提醒", 200, "invalid").is_ok());
        assert!(validate_text("a\u{0000}b", 200, "invalid").is_err());
    }

    #[test]
    fn only_matches_positive_ids_in_the_fixed_group() {
        assert_eq!(APP_USER_MODEL_ID, "com.guanmo.app");
        assert!(belongs_to_reminder_group(REMINDER_GROUP, "42", None));
        assert!(belongs_to_reminder_group(REMINDER_GROUP, "42", Some(42)));
        assert!(!belongs_to_reminder_group("other", "42", None));
        assert!(!belongs_to_reminder_group(REMINDER_GROUP, "-1", None));
        assert!(!belongs_to_reminder_group(REMINDER_GROUP, "42", Some(7)));
    }
}
