//! Whether the person is away from the computer: how long since the last key press or mouse
//! movement, and whether the screen is locked (Electron's powerMonitor in 1.x). Plain system
//! calls, no extra crates; none of them asks the user for permission.

/// Seconds since the last keyboard or mouse input, when the system tells.
pub fn idle_seconds() -> Option<f64> {
    imp::idle_seconds()
}

/// Whether the screen is locked (false when it cannot be told).
pub fn screen_locked() -> bool {
    imp::screen_locked()
}

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::c_void;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
        fn CGSessionCopyCurrentDictionary() -> *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(alloc: *const c_void, s: *const std::ffi::c_char, encoding: u32) -> *const c_void;
        fn CFDictionaryGetValue(dict: *const c_void, key: *const c_void) -> *const c_void;
        fn CFBooleanGetValue(b: *const c_void) -> u8;
        fn CFGetTypeID(v: *const c_void) -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFRelease(v: *const c_void);
    }
    /// kCGEventSourceStateCombinedSessionState and kCGAnyInputEventType.
    const COMBINED_SESSION: i32 = 0;
    const ANY_INPUT: u32 = u32::MAX;
    const UTF8: u32 = 0x0800_0100;

    pub fn idle_seconds() -> Option<f64> {
        let s = unsafe { CGEventSourceSecondsSinceLastEventType(COMBINED_SESSION, ANY_INPUT) };
        s.is_finite().then_some(s.max(0.0))
    }

    pub fn screen_locked() -> bool {
        unsafe {
            let dict = CGSessionCopyCurrentDictionary();
            if dict.is_null() {
                return false;
            }
            let key = CFStringCreateWithCString(std::ptr::null(), c"CGSSessionScreenIsLocked".as_ptr(), UTF8);
            let v = if key.is_null() { std::ptr::null() } else { CFDictionaryGetValue(dict, key) };
            let locked = !v.is_null() && CFGetTypeID(v) == CFBooleanGetTypeID() && CFBooleanGetValue(v) != 0;
            if !key.is_null() {
                CFRelease(key);
            }
            CFRelease(dict);
            locked
        }
    }
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;

    #[repr(C)]
    struct LastInputInfo {
        size: u32,
        time: u32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn GetLastInputInfo(info: *mut LastInputInfo) -> i32;
        fn OpenInputDesktop(flags: u32, inherit: i32, access: u32) -> *mut c_void;
        fn CloseDesktop(desktop: *mut c_void) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount() -> u32;
    }
    const DESKTOP_SWITCHDESKTOP: u32 = 0x0100;

    pub fn idle_seconds() -> Option<f64> {
        let mut info = LastInputInfo { size: std::mem::size_of::<LastInputInfo>() as u32, time: 0 };
        if unsafe { GetLastInputInfo(&mut info) } == 0 {
            return None;
        }
        // Both are milliseconds since start that wrap after 49 days.
        Some(unsafe { GetTickCount() }.wrapping_sub(info.time) as f64 / 1000.0)
    }

    /// The lock screen is a desktop of its own that this process cannot open.
    pub fn screen_locked() -> bool {
        let d = unsafe { OpenInputDesktop(0, 0, DESKTOP_SWITCHDESKTOP) };
        if d.is_null() {
            return true;
        }
        unsafe { CloseDesktop(d) };
        false
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    pub fn idle_seconds() -> Option<f64> {
        None
    }
    pub fn screen_locked() -> bool {
        false
    }
}
