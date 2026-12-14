//! The update from 1.x to 2.0 on Windows: 1.x sets LOCAL_GIT_DIRECTORY to its own resources\git,
//! and the installer it starts passes that on to the new MiniVault after removing the folder.
//! A Git folder from the environment without Git in it must be passed over. Its own test binary,
//! because the Git folder is chosen once per process.

use minivault_core::git::git_dir;

#[test]
fn a_git_folder_from_the_environment_that_has_no_git_is_passed_over() {
    let gone = std::env::temp_dir().join("minivault-test-removed-1x").join("resources").join("git");
    assert!(!gone.exists());
    std::env::set_var("LOCAL_GIT_DIRECTORY", &gone);
    std::env::remove_var("MINIVAULT_GIT_DIR");
    let dir = git_dir();
    assert_ne!(dir, gone);
    let bin = if cfg!(windows) { dir.join("cmd").join("git.exe") } else { dir.join("bin").join("git") };
    assert!(bin.exists(), "{} has no Git", dir.display());
}
