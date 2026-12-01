"""Cloudflare R2 (rehearsal videos), S3-compatible. Only the worker and the Next.js server hold the
keys; R2 has no row-level security, so callers must already know the objects are the user's."""

import logging
from typing import Any

import boto3
from botocore.config import Config

from app.config import Settings

log = logging.getLogger("worker.r2")

# S3 DeleteObjects accepts up to 1000 keys per call.
DELETE_BATCH = 1000


class R2Videos:
    def __init__(self, client: Any, bucket: str) -> None:
        self.client, self.bucket = client, bucket

    @classmethod
    def from_settings(cls, settings: Settings) -> "R2Videos | None":
        if not (
            settings.r2_account_id and settings.r2_access_key_id and settings.r2_secret_access_key
        ):
            return None
        client = boto3.client(
            "s3",
            endpoint_url=f"https://{settings.r2_account_id}.r2.cloudflarestorage.com",
            aws_access_key_id=settings.r2_access_key_id,
            aws_secret_access_key=settings.r2_secret_access_key.get_secret_value(),
            region_name="auto",
            # R2 doesn't support every checksum newer SDKs add by default.
            config=Config(
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )
        return cls(client, settings.r2_bucket)

    def delete_prefix(self, prefix: str) -> int:
        """Deletes every object and unfinished upload under `prefix`. Safe to repeat."""
        if not prefix.endswith("/") or len(prefix) < 3:
            raise ValueError("prefix must be a folder like '<user_id>/'")
        removed = 0
        pages = self.client.get_paginator("list_objects_v2").paginate(
            Bucket=self.bucket, Prefix=prefix
        )
        for page in pages:
            keys = [{"Key": o["Key"]} for o in page.get("Contents", [])]
            for i in range(0, len(keys), DELETE_BATCH):
                batch = keys[i : i + DELETE_BATCH]
                self.client.delete_objects(
                    Bucket=self.bucket, Delete={"Objects": batch, "Quiet": True}
                )
                removed += len(batch)

        # A rehearsal still uploading has parts but no object yet.
        uploads = self.client.list_multipart_uploads(Bucket=self.bucket, Prefix=prefix)
        for u in uploads.get("Uploads", []):
            try:
                self.client.abort_multipart_upload(
                    Bucket=self.bucket, Key=u["Key"], UploadId=u["UploadId"]
                )
            except self.client.exceptions.NoSuchUpload:
                pass
        return removed
