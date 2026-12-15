//! The checks at the API entrance: paths stay inside the vault, programs are not started unasked.
use minivault_core::api::{is_program, is_vault_relative};

#[test]
fn only_paths_inside_the_vault_pass() {
    for ok in ["", "Parts/shaft.sldprt", "Docs/notes.txt", "a/b c/ÅÄÖ.SLDASM", "..hidden/x", "x..y/z", ".gitignore", "a/.gitattributes"] {
        assert!(is_vault_relative(ok), "{ok:?} should pass");
    }
    for bad in ["/etc/passwd", "\\\\server\\share\\x", "C:\\Windows\\x.exe", "c:/x", "../x", "Parts/../../x", "a\\..\\b", "a/\0b", ".git/config", "a/.GIT/hooks/x", ".git./config", ".git /x"] {
        assert!(!is_vault_relative(bad), "{bad:?} should be refused");
    }
}

#[test]
fn programs_and_scripts_are_recognised() {
    for p in ["Tools/setup.exe", "run.BAT", "a/b/script.ps1", "Mac/Thing.app", "x.command", "link.lnk", "evil.exe.", "evil.exe "] {
        assert!(is_program(p), "{p:?} is a program");
    }
    for p in ["Parts/shaft.sldprt", "Docs/report.pdf", "Drawings/x.slddrw", "notes.txt", "exe", "folder.exe/part.sldprt"] {
        assert!(!is_program(p), "{p:?} is not a program");
    }
}
