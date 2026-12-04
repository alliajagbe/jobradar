"""The invariant that keeps a phone number out of a public repository.

The repo is public and four workflows run `git add` and commit on a schedule.
A .gitignore entry is one `git add -f` from a permanent public commit, so the
defence is that resume paths cannot resolve inside the repo at all.
"""

from __future__ import annotations

import re
import subprocess

import pytest

from jobradar import config
from jobradar.resume.paths import ResumeError, resolve


def test_default_resume_home_is_outside_the_repo():
    assert config.ROOT not in resolve("resume/master.yaml").parents


def test_a_path_inside_the_repo_is_refused(monkeypatch):
    import jobradar.resume.paths as paths
    monkeypatch.setattr(paths, "HOME", config.ROOT / "resume-data")
    with pytest.raises(ResumeError) as exc:
        paths.resolve("resume/master.yaml")
    assert "inside the public repository" in str(exc.value)


def _private_contact_details() -> list[str]:
    """The owner's phone and email, read from their private resume file outside
    the repository. Nothing personal is written here: a test that spells out
    what it guards against publishes it."""
    try:
        import yaml
        master = resolve("resume/master.yaml")
        identity = (yaml.safe_load(master.read_text()) or {}).get("identity") or {}
    except (OSError, ResumeError, ImportError):
        return []
    return [v for v in (identity.get("phone"), identity.get("email")) if isinstance(v, str) and v.strip()]


def test_no_tracked_file_contains_personal_contact_details():
    """Belt and braces: grep what git actually tracks for the contact details in
    the private resume file. Skips where there is none, as on a runner."""
    details = _private_contact_details()
    if not details:
        pytest.skip("no private resume file on this machine")
    tracked = subprocess.run(["git", "ls-files"], cwd=config.ROOT,
                             capture_output=True, text=True).stdout.split()
    parts = []
    for d in details:
        digits = re.sub(r"\D", "", d)
        if "@" not in d and len(digits) >= 7:
            # Any punctuation between the digits: 555-010-0100, (555) 010 0100.
            parts.append(r"\D{0,2}".join(re.escape(c) for c in digits[-10:]))
        else:
            parts.append(re.escape(d.split("@")[0]) + r"\s?@")
    pattern = re.compile("|".join(parts), re.I)
    offenders = []
    for name in tracked:
        path = config.ROOT / name
        if not path.is_file() or path.stat().st_size > 2_000_000:
            continue
        try:
            if pattern.search(path.read_text(encoding="utf-8", errors="ignore")):
                offenders.append(name)
        except OSError:
            continue
    assert not offenders, f"personal contact details in tracked files: {offenders}"
