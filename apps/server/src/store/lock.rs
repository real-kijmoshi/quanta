//! One process per data folder. Port of server/workspace-lock.mjs, and it reads and
//! writes the same `{"pid":N,"token":"..."}` file, so 0.14 and 1.0 respect each other.
use crate::error::{Error, Result};
use std::{fs, io::{ErrorKind, Write}, path::{Path, PathBuf}, time::Duration};

#[derive(Debug)]
pub struct WorkspaceLock {
    path: PathBuf,
    lease: String,
}

/// Is a process with this id running? An id we may not inspect still counts as running.
pub fn pid_alive(pid: u32) -> bool {
    imp::alive(pid)
}

#[cfg(unix)]
mod imp {
    pub fn alive(pid: u32) -> bool {
        let Ok(pid) = i32::try_from(pid) else { return false };
        // SAFETY: signal 0 only checks that the process exists.
        let result = unsafe { libc::kill(pid, 0) };
        if result == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
}

#[cfg(windows)]
mod imp {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, GetLastError, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    pub fn alive(pid: u32) -> bool {
        // SAFETY: plain Win32 calls; the handle is closed before returning.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return match GetLastError() {
                    ERROR_INVALID_PARAMETER => false,
                    ERROR_ACCESS_DENIED => true,
                    _ => true,
                };
            }
            let mut code = 0u32;
            let known = GetExitCodeProcess(handle, &mut code) != 0;
            CloseHandle(handle);
            // A handle can outlive its process; only STILL_ACTIVE means running.
            !known || code == STILL_ACTIVE as u32
        }
    }
}

fn read_pid(contents: &str) -> Option<u32> {
    let value: serde_json::Value = serde_json::from_str(contents).ok()?;
    let pid = value.get("pid")?.as_u64()?;
    u32::try_from(pid).ok().filter(|pid| *pid >= 1)
}

impl WorkspaceLock {
    pub fn acquire(directory: &Path) -> Result<Self> {
        let path = directory.join(".quanta.lock");
        let lease = serde_json::json!({ "pid": std::process::id(), "token": uuid::Uuid::new_v4().to_string() }).to_string();
        for _ in 0..3 {
            match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(mut handle) => {
                    handle.write_all(lease.as_bytes())?;
                    handle.sync_all()?;
                    return Ok(Self { path, lease });
                }
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
            // Someone made the file a moment ago and may not have written it yet.
            let mut contents = None;
            let mut pid = None;
            for attempt in 0..6 {
                contents = fs::read_to_string(&path).ok();
                pid = contents.as_deref().and_then(read_pid);
                if pid.is_some() || contents.is_none() { break; }
                if attempt < 5 { std::thread::sleep(Duration::from_millis(40)); }
            }
            let Some(contents) = contents else { continue }; // vanished: try again
            let Some(pid) = pid else {
                return Err(Error::internal("Workspace lock is incomplete. Check for another Quanta process before removing .quanta.lock."));
            };
            if pid_alive(pid) {
                return Err(Error::new(409, format!("This workspace is already open in Quanta process {pid}. Use the existing server.")));
            }
            // The owner is gone. Remove the file only if nobody replaced it meanwhile.
            if fs::read_to_string(&path).ok().as_deref() == Some(contents.as_str())
                && let Err(error) = fs::remove_file(&path)
                    && error.kind() != ErrorKind::NotFound { return Err(error.into()); }
        }
        Err(Error::internal("Could not acquire workspace lock"))
    }

    /// Give the folder back, only if the file is still ours.
    pub fn release(&self) {
        if fs::read_to_string(&self.path).ok().as_deref() == Some(self.lease.as_str()) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

impl Drop for WorkspaceLock {
    fn drop(&mut self) {
        self.release();
    }
}
