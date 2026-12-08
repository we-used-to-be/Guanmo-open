//! 主窗口状态记忆的启动后修正。
//!
//! `tauri-plugin-window-state` 负责保存和恢复主窗口的大小、位置与最大化状态，
//! 但它恢复尺寸时不做裁剪：保存时的显示器分辨率或 DPI 缩放与当前不同时，
//! 窗口可能大于当前显示器。本模块只在启动恢复完成后、窗口显示之前运行一次，
//! 把主窗口约束到所在显示器的工作区内。
//!
//! 坐标与尺寸统一使用物理像素：窗口几何和显示器工作区都来自系统报告的物理值。
//! 坐标可能为负（位于主显示器左侧或上方的显示器），因此比较运算使用 `i64`。

use tauri::{PhysicalPosition, PhysicalSize, Runtime, WebviewWindow};

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";

/// 物理像素矩形。坐标可以为负，尺寸非负。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PhysicalRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl PhysicalRect {
    fn right(&self) -> i64 {
        i64::from(self.x) + i64::from(self.width)
    }

    fn bottom(&self) -> i64 {
        i64::from(self.y) + i64::from(self.height)
    }

    fn contains(&self, other: &PhysicalRect) -> bool {
        i64::from(other.x) >= i64::from(self.x)
            && i64::from(other.y) >= i64::from(self.y)
            && other.right() <= self.right()
            && other.bottom() <= self.bottom()
    }
}

/// 把窗口外框矩形约束到工作区内：尺寸不超过工作区，并整体移入工作区。
///
/// `window` 必须传入**外框**（`outer_position` + `outer_size`），因为用户可见的边界是外框。
/// 窗口已完整位于工作区内时返回 `None`，表示无需调整。
pub(crate) fn fit_into_work_area(
    window: PhysicalRect,
    work_area: PhysicalRect,
) -> Option<PhysicalRect> {
    if work_area.contains(&window) {
        return None;
    }

    let width = i64::from(window.width).min(i64::from(work_area.width));
    let height = i64::from(window.height).min(i64::from(work_area.height));
    let left = i64::from(work_area.x);
    let top = i64::from(work_area.y);
    // 裁剪后 width <= work_area.width，因此 left <= left + work_area.width - width。
    let x = clamp(
        i64::from(window.x),
        left,
        left + i64::from(work_area.width) - width,
    );
    let y = clamp(
        i64::from(window.y),
        top,
        top + i64::from(work_area.height) - height,
    );

    let fitted = PhysicalRect {
        x: i32::try_from(x).unwrap_or(work_area.x),
        y: i32::try_from(y).unwrap_or(work_area.y),
        width: u32::try_from(width).unwrap_or(work_area.width),
        height: u32::try_from(height).unwrap_or(work_area.height),
    };
    (fitted != window).then_some(fitted)
}

fn clamp(value: i64, min: i64, max: i64) -> i64 {
    value.max(min).min(max)
}

/// 外框与内容区之间的差值（物理像素），包含系统装饰与看不见的调整边框。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FrameInsets {
    pub width: u32,
    pub height: u32,
}

/// 目标外框对应的内容区尺寸：`set_size` 设置的是内容区，必须扣掉装饰差值，
/// 否则外框仍会超出工作区。
pub(crate) fn inner_size(target_outer: PhysicalRect, frame: FrameInsets) -> (u32, u32) {
    (
        target_outer.width.saturating_sub(frame.width).max(1),
        target_outer.height.saturating_sub(frame.height).max(1),
    )
}

/// 在启动恢复后调用一次，把主窗口约束到所在显示器的工作区。
///
/// 任何一步失败都保持窗口现状，不影响启动。
pub(crate) fn ensure_main_window_within_work_area<R: Runtime>(window: &WebviewWindow<R>) {
    if window.label() != MAIN_WINDOW_LABEL {
        return;
    }

    let result = (|| -> tauri::Result<bool> {
        if window.is_minimized()? {
            return Ok(false);
        }
        if window.is_maximized()? {
            #[cfg(windows)]
            if let Err(err) = fit_maximized_restore_rect(window) {
                eprintln!("failed to adjust maximized window restore rectangle: {err}");
            }
            return Ok(false);
        }
        let Some(monitor) = window.current_monitor()? else {
            return Ok(false);
        };
        let work_area_ref = monitor.work_area();
        let work_area = rect(work_area_ref.position, work_area_ref.size);
        let outer = rect(window.outer_position()?, window.outer_size()?);
        let inner = window.inner_size()?;
        let frame = FrameInsets {
            width: outer.width.saturating_sub(inner.width),
            height: outer.height.saturating_sub(inner.height),
        };
        let Some(target) = fit_into_work_area(outer, work_area) else {
            return Ok(false);
        };
        let (width, height) = inner_size(target, frame);
        window.set_size(PhysicalSize::new(width, height))?;
        window.set_position(PhysicalPosition::new(target.x, target.y))?;
        Ok(true)
    })();

    match result {
        Ok(true) => eprintln!("main window restored outside the monitor work area; moved back"),
        Ok(false) => {}
        Err(err) => eprintln!("failed to keep the main window inside the monitor work area: {err}"),
    }
}

#[cfg(windows)]
fn fit_maximized_restore_rect<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), String> {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowPlacement, SetWindowPlacement, SW_HIDE, WINDOWPLACEMENT,
    };

    let monitor = window.current_monitor().map_err(|err| err.to_string())?;
    let Some(monitor) = monitor else {
        return Ok(());
    };
    let hwnd = window.hwnd().map_err(|err| err.to_string())?;
    let mut placement = WINDOWPLACEMENT {
        length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    unsafe { GetWindowPlacement(hwnd, &mut placement) }.map_err(|err| err.to_string())?;

    // WINDOWPLACEMENT 使用工作区坐标，换算到当前显示器的物理屏幕坐标。
    let work = monitor.work_area();
    let offset_x = i64::from(work.position.x) - i64::from(monitor.position().x);
    let offset_y = i64::from(work.position.y) - i64::from(monitor.position().y);
    let normal = placement.rcNormalPosition;
    let x = i32::try_from(i64::from(normal.left) + offset_x).map_err(|err| err.to_string())?;
    let y = i32::try_from(i64::from(normal.top) + offset_y).map_err(|err| err.to_string())?;
    let width = u32::try_from(i64::from(normal.right) - i64::from(normal.left))
        .map_err(|err| err.to_string())?;
    let height = u32::try_from(i64::from(normal.bottom) - i64::from(normal.top))
        .map_err(|err| err.to_string())?;
    let Some(target) = fit_into_work_area(
        PhysicalRect {
            x,
            y,
            width,
            height,
        },
        rect(work.position, work.size),
    ) else {
        return Ok(());
    };
    placement.rcNormalPosition.left =
        i32::try_from(i64::from(target.x) - offset_x).map_err(|err| err.to_string())?;
    placement.rcNormalPosition.top =
        i32::try_from(i64::from(target.y) - offset_y).map_err(|err| err.to_string())?;
    placement.rcNormalPosition.right =
        i32::try_from(i64::from(placement.rcNormalPosition.left) + i64::from(target.width))
            .map_err(|err| err.to_string())?;
    placement.rcNormalPosition.bottom =
        i32::try_from(i64::from(placement.rcNormalPosition.top) + i64::from(target.height))
            .map_err(|err| err.to_string())?;
    // 保持隐藏，SW_HIDE 不会清除已经最大化的窗口状态。
    placement.showCmd = SW_HIDE.0 as u32;
    unsafe { SetWindowPlacement(hwnd, &placement) }.map_err(|err| err.to_string())?;
    Ok(())
}

fn rect(position: PhysicalPosition<i32>, size: PhysicalSize<u32>) -> PhysicalRect {
    PhysicalRect {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    }
}

#[cfg(test)]
mod tests {
    use super::{fit_into_work_area, inner_size, FrameInsets, PhysicalRect};

    const WORK_AREA: PhysicalRect = PhysicalRect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1040,
    };

    fn rect(x: i32, y: i32, width: u32, height: u32) -> PhysicalRect {
        PhysicalRect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn window_inside_work_area_is_unchanged() {
        assert_eq!(
            fit_into_work_area(rect(100, 80, 1440, 900), WORK_AREA),
            None
        );
        assert_eq!(fit_into_work_area(rect(0, 0, 1920, 1040), WORK_AREA), None);
    }

    #[test]
    fn oversized_window_is_clamped_to_work_area_size() {
        let fitted =
            fit_into_work_area(rect(0, 0, 2880, 1800), WORK_AREA).expect("window must be adjusted");
        assert_eq!(fitted, rect(0, 0, 1920, 1040));
    }

    #[test]
    fn window_partly_outside_is_moved_back_inside() {
        let fitted = fit_into_work_area(rect(1500, 900, 1440, 900), WORK_AREA)
            .expect("window must be adjusted");
        assert_eq!(fitted, rect(480, 140, 1440, 900));

        let fitted = fit_into_work_area(rect(-600, -400, 1440, 900), WORK_AREA)
            .expect("window must be adjusted");
        assert_eq!(fitted, rect(0, 0, 1440, 900));
    }

    #[test]
    fn oversized_and_offset_window_is_clamped_and_moved() {
        let fitted = fit_into_work_area(rect(-500, 2000, 3000, 2000), WORK_AREA)
            .expect("window must be adjusted");
        assert_eq!(fitted, rect(0, 0, 1920, 1040));
    }

    #[test]
    fn negative_coordinate_work_area_keeps_negative_positions() {
        // 位于主显示器左侧的显示器：工作区坐标为负。
        let work_area = PhysicalRect {
            x: -1920,
            y: -200,
            width: 1920,
            height: 1080,
        };
        assert_eq!(
            fit_into_work_area(rect(-1500, -100, 1440, 900), work_area),
            None
        );

        let fitted = fit_into_work_area(rect(-600, -100, 1440, 900), work_area)
            .expect("window must be adjusted");
        assert_eq!(fitted, rect(-1440, -100, 1440, 900));
    }

    #[test]
    fn inner_size_is_reduced_by_the_window_frame() {
        // 外框 1920×1020、装饰差 18×10 → 内容区必须扣减，否则外框仍会超出工作区。
        let target = rect(0, 0, 1920, 1020);
        assert_eq!(
            inner_size(
                target,
                FrameInsets {
                    width: 18,
                    height: 10
                }
            ),
            (1902, 1010)
        );
    }

    #[test]
    fn inner_size_never_collapses_to_zero() {
        assert_eq!(
            inner_size(
                rect(0, 0, 10, 10),
                FrameInsets {
                    width: 18,
                    height: 40
                }
            ),
            (1, 1)
        );
    }

    #[test]
    fn extreme_values_do_not_overflow() {
        let work_area = PhysicalRect {
            x: i32::MIN,
            y: i32::MIN,
            width: u32::MAX,
            height: u32::MAX,
        };
        assert_eq!(
            fit_into_work_area(rect(i32::MAX - 30, i32::MAX - 30, 20, 20), work_area),
            None
        );
        assert_eq!(
            fit_into_work_area(rect(0, 0, u32::MAX, u32::MAX), work_area),
            Some(rect(i32::MIN, i32::MIN, u32::MAX, u32::MAX))
        );
    }
}
