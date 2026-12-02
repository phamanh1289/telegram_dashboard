"""Lắng nghe › Release: which messages announce a release / go-live."""

from telegram_dashboard.telegram.release import is_release


def test_is_release_matches_announcements():
    for t in ["Release v2.3.1 lên store chiều nay", "Mai golive nhé", "Go-live 9h sáng", "go live xong",
              "đã deploy lên prod", "Lên prod lúc 17h", "Hotfix 1.4.2", "rollout 50% production", "v3.0 đã ra"]:
        assert is_release(t), t


def test_is_release_ignores_chatter():
    for t in ["", None, "unreleased branch", "deployment note ở wiki", "ok anh", "prodigy", "version mới thế nào"]:
        assert not is_release(t), t
