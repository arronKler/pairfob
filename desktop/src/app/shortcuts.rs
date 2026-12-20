//! Platform shortcut mapping and clipboard chords, kept free of GPUI so both
//! macOS and Linux bindings are unit-tested in headless builds.

use crate::app::input::Modifiers;
use crate::herdr::engine::Direction;
use crate::model::SplitDirection;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ShortcutAction {
    StartFilter,
    OpenFind,
    OpenRename,
    ZoomText(f32),
    ResetTextSize,
    ResizeFocused(Direction),
    SwapFocused(Direction),
    FocusDirection(Direction),
    ToggleSidebar,
    Split(SplitDirection),
    ZoomFocused,
    ToggleAppearance,
    ToggleChat,
    CloseFocusedPane,
}

/// Returns the platform-appropriate shortcut hint label.
pub const fn hint(macos: &'static str, linux: &'static str) -> &'static str {
    if cfg!(target_os = "macos") {
        macos
    } else {
        linux
    }
}

fn direction(key: &str) -> Option<Direction> {
    match key {
        "left" => Some(Direction::Left),
        "right" => Some(Direction::Right),
        "up" => Some(Direction::Up),
        "down" => Some(Direction::Down),
        _ => None,
    }
}

/// Maps a key event to a window action for the target platform.
///
/// On macOS, shortcuts require `Cmd` (`modifiers.platform`).
/// On Linux, shortcuts require `Ctrl` (`modifiers.ctrl`) without `platform`,
/// and never hijack plain `Ctrl+D`, `Ctrl+R`, `Ctrl+F`, or `Ctrl+A` so
/// terminal EOF, reverse-i-search, and readline stay intact.
pub fn shortcut_action(
    key: &str,
    modifiers: Modifiers,
    function: bool,
    is_macos: bool,
) -> Option<ShortcutAction> {
    if function {
        return None;
    }
    if is_macos {
        if !modifiers.platform {
            return None;
        }
        return match key {
            "f" if modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::StartFilter)
            }
            "f" if !modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::OpenFind)
            }
            "r" if !modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::OpenRename)
            }
            "+" | "=" if !modifiers.alt && !modifiers.ctrl => Some(ShortcutAction::ZoomText(1.)),
            "-" if !modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::ZoomText(-1.))
            }
            "0" if !modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::ResetTextSize)
            }
            "left" | "right" | "up" | "down"
                if modifiers.alt && modifiers.shift && !modifiers.ctrl =>
            {
                direction(key).map(ShortcutAction::ResizeFocused)
            }
            "left" | "right" | "up" | "down"
                if modifiers.ctrl && !modifiers.alt && !modifiers.shift =>
            {
                direction(key).map(ShortcutAction::SwapFocused)
            }
            "left" | "right" | "up" | "down"
                if modifiers.alt && !modifiers.ctrl && !modifiers.shift =>
            {
                direction(key).map(ShortcutAction::FocusDirection)
            }
            "s" if modifiers.alt && !modifiers.shift && !modifiers.ctrl => {
                Some(ShortcutAction::ToggleSidebar)
            }
            "d" if modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::Split(SplitDirection::Horizontal))
            }
            "d" if !modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::Split(SplitDirection::Vertical))
            }
            "enter" if modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::ZoomFocused)
            }
            "a" if modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::ToggleAppearance)
            }
            "m" if modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::ToggleChat)
            }
            "w" if modifiers.shift && !modifiers.alt && !modifiers.ctrl => {
                Some(ShortcutAction::CloseFocusedPane)
            }
            _ => None,
        };
    }

    if !modifiers.ctrl || modifiers.platform {
        return None;
    }
    match key {
        "f" if modifiers.alt && !modifiers.shift => Some(ShortcutAction::StartFilter),
        "f" if modifiers.shift && !modifiers.alt => Some(ShortcutAction::OpenFind),
        "r" if modifiers.shift && !modifiers.alt => Some(ShortcutAction::OpenRename),
        "+" | "=" if !modifiers.alt => Some(ShortcutAction::ZoomText(1.)),
        "-" if !modifiers.shift && !modifiers.alt => Some(ShortcutAction::ZoomText(-1.)),
        "0" if !modifiers.shift && !modifiers.alt => Some(ShortcutAction::ResetTextSize),
        "left" | "right" | "up" | "down" if modifiers.alt && modifiers.shift => {
            direction(key).map(ShortcutAction::ResizeFocused)
        }
        "left" | "right" | "up" | "down" if modifiers.shift && !modifiers.alt => {
            direction(key).map(ShortcutAction::SwapFocused)
        }
        "left" | "right" | "up" | "down" if modifiers.alt && !modifiers.shift => {
            direction(key).map(ShortcutAction::FocusDirection)
        }
        "s" if modifiers.alt && !modifiers.shift => Some(ShortcutAction::ToggleSidebar),
        "d" if modifiers.alt && !modifiers.shift => {
            Some(ShortcutAction::Split(SplitDirection::Horizontal))
        }
        "d" if modifiers.shift && !modifiers.alt => {
            Some(ShortcutAction::Split(SplitDirection::Vertical))
        }
        "enter" if modifiers.shift && !modifiers.alt => Some(ShortcutAction::ZoomFocused),
        // Ctrl+Shift+A is Select All on Linux, so appearance uses Ctrl+Alt+A.
        "a" if modifiers.alt && !modifiers.shift => Some(ShortcutAction::ToggleAppearance),
        "m" if modifiers.shift && !modifiers.alt => Some(ShortcutAction::ToggleChat),
        "w" if modifiers.shift && !modifiers.alt => Some(ShortcutAction::CloseFocusedPane),
        _ => None,
    }
}

/// Cmd+V on macOS, Ctrl+Shift+V on Linux/elsewhere: plain Ctrl+V reaches
/// Vim/readline on both platforms.
pub fn is_paste(key: &str, modifiers: Modifiers) -> bool {
    key == "v" && (modifiers.platform || (modifiers.ctrl && modifiers.shift))
}

/// Cmd+C on macOS, Ctrl+Shift+C elsewhere: plain Ctrl+C keeps sending SIGINT.
pub fn is_copy(key: &str, modifiers: Modifiers) -> bool {
    key == "c" && (modifiers.platform || (modifiers.ctrl && modifiers.shift))
}

/// Cmd+A on macOS, Ctrl+Shift+A elsewhere: plain Ctrl+A keeps reaching readline.
pub fn is_select_all(key: &str, modifiers: Modifiers) -> bool {
    key == "a" && (modifiers.platform || (modifiers.ctrl && modifiers.shift))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mods(ctrl: bool, alt: bool, shift: bool, platform: bool) -> Modifiers {
        Modifiers {
            ctrl,
            alt,
            shift,
            platform,
        }
    }

    #[test]
    fn linux_does_not_hijack_plain_ctrl_terminal_chords() {
        let ctrl = mods(true, false, false, false);
        for key in ["d", "r", "f", "v", "c", "a", "w", "s", "m", "left"] {
            assert_eq!(
                shortcut_action(key, ctrl, false, false),
                None,
                "plain Ctrl+{key} must reach the terminal on Linux"
            );
        }
        assert!(!is_paste("v", ctrl));
        assert!(!is_copy("c", ctrl));
        assert!(!is_select_all("a", ctrl));
    }

    #[test]
    fn macos_does_not_hijack_plain_ctrl_v_c_a_d_r_f() {
        let ctrl = mods(true, false, false, false);
        for key in ["d", "r", "f", "v", "c", "a"] {
            assert_eq!(shortcut_action(key, ctrl, false, true), None);
        }
        assert!(!is_paste("v", ctrl));
        assert!(!is_copy("c", ctrl));
        assert!(!is_select_all("a", ctrl));
    }

    #[test]
    fn clipboard_shortcuts_require_shift_with_ctrl_or_platform() {
        let cmd = mods(false, false, false, true);
        let ctrl_shift = mods(true, false, true, false);
        assert!(is_paste("v", cmd));
        assert!(is_paste("v", ctrl_shift));
        assert!(is_copy("c", cmd));
        assert!(is_copy("c", ctrl_shift));
        assert!(is_select_all("a", cmd));
        assert!(is_select_all("a", ctrl_shift));

        // Ctrl+Shift+A on Linux must not be stolen by ToggleAppearance.
        assert_eq!(shortcut_action("a", ctrl_shift, false, false), None);
        assert_eq!(
            shortcut_action("a", mods(true, true, false, false), false, false),
            Some(ShortcutAction::ToggleAppearance)
        );
    }

    #[test]
    fn macos_focus_swap_and_resize_match_readme_without_shadowing() {
        // Cmd+Opt+arrow -> focus_direction
        assert_eq!(
            shortcut_action("left", mods(false, true, false, true), false, true),
            Some(ShortcutAction::FocusDirection(Direction::Left))
        );
        // Cmd+Ctrl+arrow -> swap_focused
        assert_eq!(
            shortcut_action("right", mods(true, false, false, true), false, true),
            Some(ShortcutAction::SwapFocused(Direction::Right))
        );
        // Cmd+Opt+Shift+arrow -> resize_focused
        assert_eq!(
            shortcut_action("up", mods(false, true, true, true), false, true),
            Some(ShortcutAction::ResizeFocused(Direction::Up))
        );
    }

    #[test]
    fn linux_focus_swap_and_resize_are_all_distinct_and_reachable() {
        // Ctrl+Alt+arrow -> focus_direction
        assert_eq!(
            shortcut_action("left", mods(true, true, false, false), false, false),
            Some(ShortcutAction::FocusDirection(Direction::Left))
        );
        // Ctrl+Shift+arrow -> swap_focused
        assert_eq!(
            shortcut_action("right", mods(true, false, true, false), false, false),
            Some(ShortcutAction::SwapFocused(Direction::Right))
        );
        // Ctrl+Alt+Shift+arrow -> resize_focused
        assert_eq!(
            shortcut_action("down", mods(true, true, true, false), false, false),
            Some(ShortcutAction::ResizeFocused(Direction::Down))
        );
    }

    #[test]
    fn linux_split_find_rename_and_filter_use_ctrl_shift_or_ctrl_alt() {
        let ctrl_shift = mods(true, false, true, false);
        let ctrl_alt = mods(true, true, false, false);
        assert_eq!(
            shortcut_action("d", ctrl_shift, false, false),
            Some(ShortcutAction::Split(SplitDirection::Vertical))
        );
        assert_eq!(
            shortcut_action("d", ctrl_alt, false, false),
            Some(ShortcutAction::Split(SplitDirection::Horizontal))
        );
        assert_eq!(
            shortcut_action("f", ctrl_shift, false, false),
            Some(ShortcutAction::OpenFind)
        );
        assert_eq!(
            shortcut_action("f", ctrl_alt, false, false),
            Some(ShortcutAction::StartFilter)
        );
        assert_eq!(
            shortcut_action("r", ctrl_shift, false, false),
            Some(ShortcutAction::OpenRename)
        );
        assert_eq!(
            shortcut_action("m", ctrl_shift, false, false),
            Some(ShortcutAction::ToggleChat)
        );
        assert_eq!(
            shortcut_action("w", ctrl_shift, false, false),
            Some(ShortcutAction::CloseFocusedPane)
        );
        assert_eq!(
            shortcut_action("enter", ctrl_shift, false, false),
            Some(ShortcutAction::ZoomFocused)
        );
    }

    #[test]
    fn macos_find_rename_and_split_keep_cmd_chords() {
        let cmd = mods(false, false, false, true);
        let cmd_shift = mods(false, false, true, true);
        assert_eq!(
            shortcut_action("f", cmd, false, true),
            Some(ShortcutAction::OpenFind)
        );
        assert_eq!(
            shortcut_action("f", cmd_shift, false, true),
            Some(ShortcutAction::StartFilter)
        );
        assert_eq!(
            shortcut_action("r", cmd, false, true),
            Some(ShortcutAction::OpenRename)
        );
        assert_eq!(
            shortcut_action("d", cmd, false, true),
            Some(ShortcutAction::Split(SplitDirection::Vertical))
        );
        assert_eq!(
            shortcut_action("d", cmd_shift, false, true),
            Some(ShortcutAction::Split(SplitDirection::Horizontal))
        );
        assert_eq!(
            shortcut_action("a", cmd_shift, false, true),
            Some(ShortcutAction::ToggleAppearance)
        );
    }
}
