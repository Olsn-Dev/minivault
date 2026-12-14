//! Wish 1: connecting with the folder of an existing copy opens it as it is, and a vault is never
//! put inside another vault (1.x made nut-runner-cad/nut-runner-cad).
mod support;

use minivault_core::paths::{clone_repo, vault_target, VaultTarget};
use std::path::Path;
use support::TempDir;

fn fake_clone(dir: &Path, url: &str, lfs: bool) {
    std::fs::create_dir_all(dir.join(".git")).unwrap();
    std::fs::write(dir.join(".git/config"), format!("[core]\n\tbare = false\n[remote \"origin\"]\n\turl = {url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n")).unwrap();
    if lfs {
        std::fs::write(dir.join(".gitattributes"), "*.sldprt filter=lfs diff=lfs merge=lfs -text lockable\n").unwrap();
    }
}

#[test]
fn the_repo_of_a_clone_is_read_from_its_origin() {
    let t = TempDir::new("mv2-target");
    for (url, want) in [
        ("https://github.com/Olsn-Dev/Nut-Runner.git", "olsn-dev/nut-runner"),
        ("https://x-access-token@github.com/acme/vault/", "acme/vault"),
        ("git@github.com:acme/vault.git", "acme/vault"),
        ("http://127.0.0.1:4000/acme/vault.git", "acme/vault"),
    ] {
        fake_clone(t.path(), url, false);
        assert_eq!(clone_repo(t.path()).as_deref(), Some(want), "{url}");
    }
    assert_eq!(clone_repo(&t.path().join("none")), None);
}

#[test]
fn the_chosen_folder_is_reused_when_it_already_is_this_vault() {
    let t = TempDir::new("mv2-target");
    let vault = t.path().join("nut-runner");
    fake_clone(&vault, "https://github.com/acme/nut-runner.git", true);
    std::fs::create_dir_all(vault.join("Parts")).unwrap();
    // The vault folder itself, a folder inside it, or the folder above it (as before).
    assert_eq!(vault_target(&vault, "acme", "nut-runner", &[]), VaultTarget::Reuse(vault.clone()));
    assert_eq!(vault_target(&vault.join("Parts"), "Acme", "Nut-Runner", &[]), VaultTarget::Reuse(vault.clone()));
    assert_eq!(vault_target(t.path(), "acme", "nut-runner", &[]), VaultTarget::New(vault.clone()));
}

#[test]
fn a_vault_is_never_put_inside_another() {
    let t = TempDir::new("mv2-target");
    let other = t.path().join("other");
    fake_clone(&other, "https://github.com/acme/other.git", true);
    let r = vault_target(&other.join("Parts"), "acme", "nut-runner", &[]);
    assert_eq!(r, VaultTarget::InsideVault { dir: other.join("Parts/nut-runner"), outer: other.clone() });
    // A remembered vault without LFS attributes counts too; any other Git folder (a home folder in
    // Git) does not.
    let plain = t.path().join("plain");
    fake_clone(&plain, "https://github.com/me/dotfiles.git", false);
    assert_eq!(vault_target(&plain, "acme", "nut-runner", &[]), VaultTarget::New(plain.join("nut-runner")));
    assert!(matches!(vault_target(&plain, "acme", "nut-runner", &[plain.clone()]), VaultTarget::InsideVault { .. }));
    // <chosen>/<repo> that is a copy of another repository is not opened as this vault.
    let x = t.path().join("x");
    fake_clone(&x.join("nut-runner"), "https://github.com/someone/nut-runner-old.git", false);
    assert_eq!(vault_target(&x, "acme", "nut-runner", &[]), VaultTarget::OtherRepo(x.join("nut-runner")));
}
