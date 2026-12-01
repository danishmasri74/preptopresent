from typing import Any
from uuid import uuid4

import pytest

from app.context import JobContext
from app.jobs import dispatch


class FakeResult:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = rows

    def fetchall(self) -> list[dict[str, Any]]:
        return self.rows


class FakeConn:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = rows
        self.queries: list[tuple[str, Any]] = []

    def execute(self, sql: str, params: Any = None) -> FakeResult:
        self.queries.append((sql, params))
        return FakeResult(self.rows)


class FakeBucket:
    def __init__(self, name: str, log: list[tuple[str, list[str]]]) -> None:
        self.name, self.log = name, log

    def remove(self, paths: list[str]) -> None:
        self.log.append((self.name, paths))


class FakeAdmin:
    def __init__(self, error: Exception | None = None) -> None:
        self.deleted: list[str] = []
        self.error = error

    def delete_user(self, uid: str) -> None:
        if self.error:
            raise self.error
        self.deleted.append(uid)


class FakeSupabase:
    def __init__(self, admin: FakeAdmin) -> None:
        self.removed: list[tuple[str, list[str]]] = []
        self.storage = self
        self.auth = type("Auth", (), {"admin": admin})()

    def from_(self, bucket: str) -> FakeBucket:
        return FakeBucket(bucket, self.removed)


class FakeR2:
    def __init__(self, count: int = 0) -> None:
        self.prefixes: list[str] = []
        self.count = count

    def delete_prefix(self, prefix: str) -> int:
        self.prefixes.append(prefix)
        return self.count


def test_removes_files_then_user() -> None:
    uid = uuid4()
    rows = [
        {"bucket_id": "decks", "name": f"{uid}/p1/d1.pdf"},
        {"bucket_id": "slide-images", "name": f"{uid}/p1/d1/001.png"},
        {"bucket_id": "slide-images", "name": f"{uid}/p1/d1/002.png"},
    ]
    conn, admin = FakeConn(rows), FakeAdmin()
    sb = FakeSupabase(admin)

    r2 = FakeR2(count=2)
    result = dispatch(
        "delete_account", {"user_id": str(uid)}, JobContext(conn=conn, supabase=sb, r2=r2)
    )

    assert result == {"files_removed": 3, "videos_removed": 2}
    assert r2.prefixes == [f"{uid}/"]
    assert sb.removed == [
        ("decks", [f"{uid}/p1/d1.pdf"]),
        ("slide-images", [f"{uid}/p1/d1/001.png", f"{uid}/p1/d1/002.png"]),
    ]
    assert admin.deleted == [str(uid)]
    # Only the user's own folder is listed.
    assert conn.queries[0][1][1] == f"{uid}/%"


def test_retry_after_user_already_gone_succeeds() -> None:
    conn = FakeConn([])
    sb = FakeSupabase(FakeAdmin(error=RuntimeError("User not found")))
    result = dispatch(
        "delete_account", {"user_id": str(uuid4())}, JobContext(conn=conn, supabase=sb)
    )
    assert result == {"files_removed": 0, "videos_removed": 0}


def test_other_auth_errors_are_retried() -> None:
    sb = FakeSupabase(FakeAdmin(error=RuntimeError("connection reset")))
    with pytest.raises(RuntimeError, match="connection reset"):
        dispatch(
            "delete_account", {"user_id": str(uuid4())}, JobContext(conn=FakeConn([]), supabase=sb)
        )


def test_rejects_missing_user_id() -> None:
    with pytest.raises(ValueError):
        dispatch("delete_account", {}, JobContext(conn=FakeConn([]), supabase=object()))


def test_production_without_r2_refuses(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "app.delete_account.get_settings",
        lambda: type("S", (), {"environment": "production"})(),
    )
    sb = FakeSupabase(FakeAdmin())
    with pytest.raises(RuntimeError, match="R2 is not configured"):
        dispatch(
            "delete_account", {"user_id": str(uuid4())}, JobContext(conn=FakeConn([]), supabase=sb)
        )
    # The account itself is kept until the videos can be removed.
    assert sb.auth.admin.deleted == []


class FakeS3:
    """Just enough of the boto3 S3 client for R2Videos.delete_prefix."""

    class exceptions:  # noqa: N801 - mirrors boto3's attribute
        class NoSuchUpload(Exception):
            pass

    def __init__(self, keys: list[str], uploads: list[dict[str, str]]) -> None:
        self.keys, self.uploads = keys, uploads
        self.deleted: list[str] = []
        self.aborted: list[str] = []

    def get_paginator(self, _name: str) -> Any:
        keys = self.keys

        class P:
            def paginate(self, Bucket: str, Prefix: str) -> list[dict[str, Any]]:  # noqa: N803
                return [{"Contents": [{"Key": k} for k in keys if k.startswith(Prefix)]}]

        return P()

    def delete_objects(self, Bucket: str, Delete: dict[str, Any]) -> None:  # noqa: N803
        self.deleted += [o["Key"] for o in Delete["Objects"]]

    def list_multipart_uploads(self, Bucket: str, Prefix: str) -> dict[str, Any]:  # noqa: N803
        return {"Uploads": [u for u in self.uploads if u["Key"].startswith(Prefix)]}

    def abort_multipart_upload(self, Bucket: str, Key: str, UploadId: str) -> None:  # noqa: N803
        self.aborted.append(UploadId)


def test_r2_deletes_only_the_users_folder_and_open_uploads() -> None:
    from app.r2 import R2Videos

    s3 = FakeS3(
        keys=["u1/s1.webm", "u1/s2.webm", "u10/s3.webm"],
        uploads=[{"Key": "u1/s4.webm", "UploadId": "up4"}, {"Key": "u2/s5.webm", "UploadId": "x"}],
    )
    assert R2Videos(s3, "videos").delete_prefix("u1/") == 2
    assert s3.deleted == ["u1/s1.webm", "u1/s2.webm"]
    assert s3.aborted == ["up4"]
    with pytest.raises(ValueError):
        R2Videos(s3, "videos").delete_prefix("u1")
