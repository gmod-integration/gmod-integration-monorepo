"""Offline MinIO capture guards, including concurrent object replacement."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


SCRIPT = Path(__file__).resolve().parents[1] / 'proxmox-plakar-backup.py'
SPEC = importlib.util.spec_from_file_location('proxmox_plakar_minio', SCRIPT)
backup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backup)


class ClientError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.response = {'Error': {'Code': code}}


class MinioCaptureTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.payload = Path(temporary.name) / 'payload'
        self.item = {'Key': 'nested/object.bin', 'ETag': '"version-one"', 'Size': 3}
        self.client = mock.Mock()
        self.client.list_buckets.return_value = {'Buckets': [{'Name': 'fixture-bucket'}]}
        self.client.get_bucket_versioning.return_value = {}
        self.client.get_paginator.return_value.paginate.return_value = [{'Contents': [self.item]}]
        self.client.get_object_tagging.return_value = {'TagSet': [{'Key': 'fixture', 'Value': 'tag'}]}
        modules = {
            'boto3': SimpleNamespace(client=mock.Mock(return_value=self.client)),
            'botocore.config': SimpleNamespace(Config=mock.Mock()),
            'botocore.exceptions': SimpleNamespace(ClientError=ClientError),
        }
        for patch in (
            mock.patch.dict('sys.modules', modules),
            mock.patch.object(backup, 'EXPECTED_BUCKETS', {'fixture-bucket'}),
            mock.patch.object(backup, 'container_environment', return_value={
                'MINIO_ROOT_USER': 'fixture-user', 'MINIO_ROOT_PASSWORD': 'fixture-password'}),
            mock.patch.object(backup, 'check_space'),
            mock.patch.object(backup, 'optional_s3', return_value={}),
        ):
            patch.start()
            self.addCleanup(patch.stop)
        self.container = {'NetworkSettings': {'Networks': {
            'gmod-production_net': {'IPAddress': '172.30.115.130'}}}}

    def response(self, content=b'old', etag='"version-one"', length=None):
        return {'Body': io.BytesIO(content), 'ETag': etag,
                'ContentLength': len(content) if length is None else length,
                'ContentType': 'application/octet-stream', 'Metadata': {'fixture': 'metadata'}}

    def capture(self):
        return backup.capture_minio(self.container, self.payload)

    def saved_objects(self):
        return list((self.payload / 'minio' / 'objects').glob('*/*'))

    def test_unchanged_object_is_conditionally_downloaded_once_and_hashed(self):
        response = self.response()
        self.client.get_object.return_value = response
        summary = self.capture()
        self.client.get_object.assert_called_once_with(
            Bucket='fixture-bucket', Key=self.item['Key'], IfMatch=self.item['ETag'])
        self.client.head_object.assert_not_called()
        self.assertTrue(response['Body'].closed)
        self.assertEqual(self.saved_objects()[0].read_bytes(), b'old')
        details = json.loads((self.payload / 'minio' / 'metadata' / 'fixture-bucket' / 'objects.json').read_bytes())
        captured = details['objects'][0]
        self.assertEqual(captured['sha256'], hashlib.sha256(b'old').hexdigest())
        self.assertEqual(captured['metadata']['ETag'], self.item['ETag'])
        self.assertEqual(captured['tags'], [{'Key': 'fixture', 'Value': 'tag'}])
        self.assertEqual(summary['object_count'], 1)

    def test_changed_object_refreshes_etag_and_size_before_conditional_retry(self):
        response = self.response(b'new longer version', '"version-two"')
        self.client.get_object.side_effect = [ClientError('PreconditionFailed'), response]
        self.client.head_object.return_value = {
            'ETag': '"version-two"', 'ContentLength': len(b'new longer version')}
        summary = self.capture()
        self.assertEqual(self.client.get_object.call_args_list, [
            mock.call(Bucket='fixture-bucket', Key=self.item['Key'], IfMatch='"version-one"'),
            mock.call(Bucket='fixture-bucket', Key=self.item['Key'], IfMatch='"version-two"'),
        ])
        self.client.head_object.assert_called_once_with(Bucket='fixture-bucket', Key=self.item['Key'])
        self.assertEqual(self.saved_objects()[0].read_bytes(), b'new longer version')
        self.assertEqual(summary['bytes'], len(b'new longer version'))
        self.assertTrue(response['Body'].closed)

    def test_repeated_changes_stop_after_three_conditional_attempts(self):
        self.client.get_object.side_effect = ClientError('PreconditionFailed')
        self.client.head_object.side_effect = [
            {'ETag': '"version-two"', 'ContentLength': 4},
            {'ETag': '"version-three"', 'ContentLength': 5},
        ]
        with self.assertRaisesRegex(backup.BackupError, 'minio_object_changed_repeatedly'):
            self.capture()
        self.assertEqual(self.client.get_object.call_count, 3)
        self.assertEqual(self.client.head_object.call_count, 2)
        self.assertEqual(self.client.get_object.call_args.kwargs['IfMatch'], '"version-three"')
        self.assertEqual(self.saved_objects(), [])

    def test_other_get_errors_are_not_retried_or_skipped(self):
        self.client.get_object.side_effect = ClientError('AccessDenied')
        with self.assertRaises(ClientError):
            self.capture()
        self.client.get_object.assert_called_once()
        self.client.head_object.assert_not_called()
        self.assertEqual(self.saved_objects(), [])

    def test_incomplete_refreshed_metadata_refuses_another_download(self):
        for metadata in ({'ETag': '"new"'}, {'ContentLength': 3}, {'ETag': '', 'ContentLength': 3},
                         {'ETag': '"new"', 'ContentLength': -1}):
            with self.subTest(metadata=metadata):
                self.client.get_object.reset_mock()
                self.client.get_object.side_effect = ClientError('PreconditionFailed')
                self.client.head_object.return_value = metadata
                with self.assertRaisesRegex(backup.BackupError, 'minio_object_metadata_missing'):
                    backup.get_minio_object(self.client, 'fixture-bucket', self.item)
                self.client.get_object.assert_called_once()

    def test_response_metadata_mismatch_closes_body_before_creating_a_file(self):
        for field, value, reason in (
            ('ETag', '"unexpected"', 'minio_object_etag_changed'),
            ('ETag', None, 'minio_object_etag_changed'),
            ('ContentLength', 4, 'minio_object_size_changed'),
        ):
            with self.subTest(field=field, value=value):
                response = self.response()
                response[field] = value
                self.client.get_object.return_value = response
                with self.assertRaisesRegex(backup.BackupError, reason):
                    self.capture()
                self.assertTrue(response['Body'].closed)
                self.assertEqual(self.saved_objects(), [])

    def test_truncated_object_is_rejected_after_closing_body(self):
        response = self.response(b'ab', length=3)
        self.client.get_object.return_value = response
        with self.assertRaisesRegex(backup.BackupError, 'minio_object_size_changed'):
            self.capture()
        self.assertTrue(response['Body'].closed)

    def test_destination_open_failure_still_closes_body(self):
        response = self.response()
        self.client.get_object.return_value = response
        with mock.patch.object(backup.os, 'open', side_effect=PermissionError('fixture')):
            with self.assertRaises(PermissionError):
                self.capture()
        self.assertTrue(response['Body'].closed)

    def test_stream_read_failure_still_closes_body_and_refuses_backup(self):
        response = self.response()
        response['Body'] = mock.Mock()
        response['Body'].read.side_effect = OSError('fixture stream failure')
        self.client.get_object.return_value = response
        with self.assertRaises(OSError):
            self.capture()
        response['Body'].close.assert_called_once()


if __name__ == '__main__':
    unittest.main()
