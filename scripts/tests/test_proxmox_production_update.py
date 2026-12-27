"""Offline release safety checks; never contact production, Docker or GHCR."""
from __future__ import annotations

import contextlib
import copy
import datetime as dt
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / 'proxmox-production-update.py'
SPEC = importlib.util.spec_from_file_location('proxmox_production_update', SCRIPT)
update = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(update)

ROLES = ('api', 'websocket', 'discord')
REVISION = 'a' * 40
NEXT_REVISION = 'b' * 40
COUNTS = {'api': 2, 'websocket': 2, 'discord': 1}
REPOSITORIES = {role: 'ghcr.io/gmod-integration/gmod-integration-' + role for role in ROLES}
IMAGES = {role: REPOSITORIES[role] + '@sha256:' + str(i + 1) * 64 for i, role in enumerate(ROLES)}


def inspected_images(revision=REVISION):
    return {role: {
        'Id': 'sha256:' + str(i + 4) * 64,
        'RepoDigests': [IMAGES[role]],
        'Config': {'Labels': {'org.opencontainers.image.revision': revision}},
    } for i, role in enumerate(ROLES)}


def configuration(images=None):
    services = {}
    for role in (*ROLES, 'prisma-migrate', 'webhook-relay', 'mariadb', 'mongo', 'redis', 'minio', 'traefik', 'cloudflared'):
        image = 'fixture/' + role + '@sha256:' + 'a' * 64
        services[role] = {'image': image, 'restart': 'unless-stopped', 'networks': {'gmod_net': None}}
    for role in ROLES:
        services[role].update(
            deploy={'replicas': COUNTS[role]},
            environment={'MARIA_HOST': 'mariadb', 'MARIA_PASSWORD': 'fixture-$-#-password',
                         'PRIVACY_HASH_SECRET': 'fixture-private-key',
                         'DISCORD_RELAY_URL': 'http://webhook-relay:3000'},
            command=['/bin/sh', '-lc', 'bun scripts/swarm-migration-status.ts && exec bun fixture-' + role],
        )
    services['prisma-migrate'].update(
        image=services['api']['image'], deploy={'replicas': 0}, restart='no',
        environment=copy.deepcopy(services['api']['environment']),
        command=['/bin/sh', '-lc', 'exec bun scripts/swarm-migrate.ts'],
    )
    for name in ('mariadb', 'mongo', 'redis', 'minio'):
        services[name]['volumes'] = [{'type': 'volume', 'source': name + '_data', 'target': '/fixture/' + name}]
    services['traefik']['ports'] = [{'host_ip': '127.0.0.1', 'published': '80', 'target': 80}]
    services['cloudflared'].update(network_mode='host', profiles=['tunnel'])
    result = {
        'name': 'gmod-production', 'services': services,
        'volumes': {name + '_data': {'name': 'gmod_production_final_' + name} for name in ('mariadb', 'mongo', 'redis', 'minio')},
        'networks': {'gmod_net': {'name': 'gmod-production_net', 'driver': 'bridge',
                                 'ipam': {'config': [{'subnet': '172.30.115.0/24', 'gateway': '172.30.115.128'}]}}},
    }
    if images:
        for role, image in images.items():
            result['services'][role]['image'] = image
        result['services']['prisma-migrate']['image'] = images['api']
    return result


def ledger(name='0_initial', checksum='a' * 64, finished=True, rolled_back=False):
    return {'migration_name': name, 'checksum': checksum,
            'finished_at': '2026-11-25T00:00:00Z' if finished else None,
            'rolled_back_at': '2026-11-25T00:00:01Z' if rolled_back else None}


class MigrationPreflightTests(unittest.TestCase):
    def setUp(self):
        self.expected = {'0_initial': 'a' * 64, '20261126_added_column': 'b' * 64}

    def test_new_pending_migration_is_allowed_after_matching_existing_history(self):
        update.validate_ledger(self.expected, [ledger()])

    def test_absent_or_empty_history_never_authorizes_existing_production(self):
        for rows in (None, [], [ledger(finished=False, rolled_back=True)]):
            with self.subTest(rows=rows), self.assertRaises(update.UpdateError):
                update.validate_ledger(self.expected, rows)

    def test_edited_or_missing_applied_migration_is_refused(self):
        for expected in ({'0_initial': 'c' * 64}, {'20261126_added_column': 'b' * 64}, {}):
            with self.subTest(expected=expected), self.assertRaises(update.UpdateError):
                update.validate_ledger(expected, [ledger()])

    def test_unknown_active_history_is_refused(self):
        with self.assertRaises(update.UpdateError):
            update.validate_ledger(self.expected, [ledger(), ledger('unknown_legacy_migration')])

    def test_unfinished_active_migration_is_refused_before_another_attempt(self):
        with self.assertRaises(update.UpdateError):
            update.validate_ledger(self.expected, [ledger(), ledger('20261126_added_column', 'b' * 64, finished=False)])

    def test_historical_rolled_back_attempt_does_not_mask_successful_history(self):
        update.validate_ledger(self.expected, [ledger(), ledger('old_rolled_back_attempt', finished=False, rolled_back=True)])


class ReleaseIdentityTests(unittest.TestCase):
    def test_only_expected_immutable_repositories_are_accepted(self):
        result = update.inspect_release(inspected_images())
        self.assertEqual(result['revision'], REVISION)
        self.assertEqual(result['images'], IMAGES)

    def test_mutable_or_other_repository_cannot_be_selected(self):
        for image in (REPOSITORIES['api'] + ':latest',
                      'ghcr.io/another-owner/gmod-integration-api@sha256:' + '1' * 64,
                      REPOSITORIES['discord'] + '@sha256:' + '1' * 64,
                      REPOSITORIES['api'] + '@sha256:' + 'z' * 64):
            inspected = inspected_images()
            inspected['api']['RepoDigests'] = [image]
            with self.subTest(image=image), self.assertRaises(update.UpdateError):
                update.inspect_release(inspected)

    def test_missing_or_mismatching_source_revision_is_refused(self):
        for revision in (None, 'not-a-commit', NEXT_REVISION):
            inspected = inspected_images()
            inspected['websocket']['Config']['Labels']['org.opencontainers.image.revision'] = revision
            with self.subTest(revision=revision), self.assertRaises(update.UpdateError):
                update.inspect_release(inspected)


class CandidatePreservationTests(unittest.TestCase):
    def test_changing_only_three_images_and_exact_migration_image_is_allowed(self):
        update.validate_config(configuration(), configuration(IMAGES), IMAGES)

    def test_storage_secret_network_or_non_backend_image_change_is_refused(self):
        changes = {
            'volume_name': lambda cfg: cfg['volumes']['mariadb_data'].update(name='wrong_empty_database'),
            'volume_mount': lambda cfg: cfg['services']['mariadb']['volumes'][0].update(source='other_data'),
            'database_image': lambda cfg: cfg['services']['mariadb'].update(image='mariadb:latest'),
            'private_key': lambda cfg: cfg['services']['api']['environment'].update(PRIVACY_HASH_SECRET='changed'),
            'database_password': lambda cfg: cfg['services']['api']['environment'].update(MARIA_PASSWORD='changed'),
            'relay': lambda cfg: cfg['services']['webhook-relay'].update(image='relay:latest'),
            'tunnel': lambda cfg: cfg['services']['cloudflared'].update(image='cloudflare/cloudflared:latest'),
            'gateway': lambda cfg: cfg['networks']['gmod_net']['ipam']['config'][0].update(gateway='172.30.115.1'),
            'writer_count': lambda cfg: cfg['services']['discord']['deploy'].update(replicas=2),
            'command': lambda cfg: cfg['services']['api'].update(command=['bun', 'unreviewed-entrypoint.ts']),
        }
        for change, mutate in changes.items():
            before, candidate = configuration(), configuration(IMAGES)
            mutate(candidate)
            with self.subTest(change=change), self.assertRaises(update.UpdateError):
                update.validate_config(before, candidate, IMAGES)

    def test_migration_must_use_exact_candidate_api_digest(self):
        candidate = configuration(IMAGES)
        candidate['services']['prisma-migrate']['image'] = configuration()['services']['api']['image']
        with self.assertRaises(update.UpdateError):
            update.validate_config(configuration(), candidate, IMAGES)

class PrivateStateTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.root.chmod(0o700)
        self.runtime = update.Updater(state_dir=self.root, current=self.root / 'current', releases=self.root / 'releases')

    def test_state_write_uses_private_permissions_and_is_readable_by_status(self):
        state = {'version': 1, 'status': 'ready', 'selected': {'revision': REVISION, 'images': IMAGES}}
        update.write_json(self.runtime.state_file, state)
        self.assertEqual(self.runtime.state_file.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.runtime.status(), state)
        self.assertEqual(list(self.root.glob('.state.json-*')), [])

    def test_world_readable_state_is_refused(self):
        self.runtime.state_file.write_text(json.dumps({'version': 1, 'status': 'ready'}))
        self.runtime.state_file.chmod(0o644)
        with self.assertRaises(update.UpdateError):
            self.runtime.status()

    def test_symlinked_state_is_refused_without_following_target(self):
        outside = self.root / 'outside.json'
        outside.write_text('{"version":1,"status":"ready"}')
        outside.chmod(0o600)
        self.runtime.state_file.symlink_to(outside)
        with self.assertRaises(update.UpdateError):
            self.runtime.status()

    def test_private_working_directory_rejects_symlinks_and_shared_permissions(self):
        shared = self.root / 'shared'
        shared.mkdir(mode=0o755)
        linked = self.root / 'linked'
        linked.symlink_to(shared, target_is_directory=True)
        for path in (shared, linked):
            with self.subTest(path=path), self.assertRaises(update.UpdateError):
                update.private_dir(path)

    def test_runner_never_inherits_shell_image_override_or_remote_docker_endpoint(self):
        with mock.patch.dict(os.environ, {'API_IMAGE': 'injected:latest', 'DOCKER_HOST': 'tcp://attacker:2375',
                                         'DOCKER_CONTEXT': 'attacker', 'AWS_SECRET_ACCESS_KEY': 'private-fixture'}):
            runner = update.Runner()
        with mock.patch.object(update.subprocess, 'run', return_value=mock.Mock(returncode=0, stdout=b'ok', stderr=b'')) as run:
            self.assertEqual(runner.run(['docker', 'fixture']), b'ok')
        environment = run.call_args.kwargs['env']
        self.assertEqual(environment['DOCKER_HOST'], 'unix:///var/run/docker.sock')
        self.assertNotIn('API_IMAGE', environment)
        self.assertNotIn('DOCKER_CONTEXT', environment)
        self.assertNotIn('AWS_SECRET_ACCESS_KEY', environment)

    def test_failed_command_keeps_private_bytes_out_of_error(self):
        log = io.BytesIO()
        runner = update.Runner(log=log)
        process = mock.Mock(returncode=1, stdout=b'fixture-token', stderr=b'fixture-database-record')
        with mock.patch.object(update.subprocess, 'run', return_value=process):
            with self.assertRaises(update.UpdateError) as raised:
                runner.run(['docker', 'fixture'])
        self.assertNotIn('fixture-token', str(raised.exception))
        self.assertNotIn('fixture-database-record', str(raised.exception))
        self.assertIn(b'fixture-token', log.getvalue())

class CoordinatedUpdateTests(unittest.TestCase):
    """Exercise real durable updater decisions with all external operations replaced."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.root.chmod(0o700)
        self.releases = self.root / 'releases'
        self.releases.mkdir(mode=0o700)
        self.bundle = self.releases / 'existing' / 'bundle'
        self.bundle.mkdir(mode=0o700, parents=True)
        self.current = self.root / 'current'
        self.current.symlink_to(self.bundle, target_is_directory=True)
        self.staged = self.releases / 'candidate' / 'bundle'
        self.staged.mkdir(mode=0o700, parents=True)
        self.runtime = update.Updater(state_dir=self.root / 'state', current=self.current, releases=self.releases)
        self.events = []
        self.baseline = {'revision': REVISION, 'images': copy.deepcopy(IMAGES)}
        self.next_release = {'revision': NEXT_REVISION, 'images': {
            role: REPOSITORIES[role] + '@sha256:' + str(i + 4) * 64 for i, role in enumerate(ROLES)
        }}
        self.live = {'bundle': self.bundle, 'config': configuration(), 'api_id': 'live-api-one',
                     'containers': [{'Id': 'live-api-one', 'Config': {'Image': configuration()['services']['api']['image'],
                          'Labels': {'com.docker.compose.project': 'gmod-production', 'com.docker.compose.service': 'api'}},
                          'State': {'Running': True}}]}
        self.mocks = {}

        def operation(name, result=None):
            def call(*args, **kwargs):
                self.events.append((name, args))
                return result
            return call

        @contextlib.contextmanager
        def lock():
            self.events.append(('backup_lock', ()))
            try:
                yield
            finally:
                self.events.append(('backup_unlock', ()))

        def target():
            update.private_dir(self.runtime.state_dir)
            return self.bundle

        overrides = {
            'target': target,
            'runtime': lambda: self.live,
            'candidate': lambda: copy.deepcopy(self.baseline),
            'expected_migrations': lambda *args: {'0_initial': 'a' * 64, '20261126_added_column': 'b' * 64},
            'image_metadata': lambda *args: {'version': 1, 'release_mode': 'auto', 'migrations': {}},
            'current_ledger': lambda *args: [ledger()],
            'schema': operation('schema'),
            'verify_provenance': operation('verify_provenance'),
            'cancel_migration': operation('cancel_migration'),
            'backup': operation('backup', {'status': 'success', 'snapshot_id': 'd' * 64}),
            'backup_lock': lock,
            'stage': operation('stage', self.staged),
            'stop_writers': operation('stop_writers'),
            'migrate': operation('migrate'),
            'guard': operation('guard'),
            'start_writers': operation('start_writers'),
            'verify_apps': operation('verify_apps'),
            'switch': operation('switch'),
            # Automatic recovery boundaries.
            'remove_update_tasks': operation('remove_update_tasks'),
            'cleanup_rolling': operation('cleanup_rolling'),
            'ledger_via': lambda *args: [ledger()],
            'adoptable': lambda *args: False,
            'service_containers': lambda *args, **kwargs: [],
        }
        for name, effect in overrides.items():
            patcher = mock.patch.object(self.runtime, name, side_effect=effect, create=True)
            self.mocks[name] = patcher.start()
            self.addCleanup(patcher.stop)
        patcher = mock.patch.object(self.runtime.runner, 'run', side_effect=AssertionError('Unexpected external process in offline test'))
        patcher.start()
        self.addCleanup(patcher.stop)

    def initialize(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.runtime.initialize()
        self.events.clear()
        for operation in self.mocks.values():
            operation.reset_mock()

    def available_release(self):
        self.mocks['candidate'].side_effect = None
        self.mocks['candidate'].return_value = copy.deepcopy(self.next_release)

    def names(self):
        return [name for name, _ in self.events]

    def test_initialization_records_baseline_without_deploying_or_stopping(self):
        self.runtime.initialize()
        state = self.runtime.status()
        self.assertEqual(state['status'], 'ready')
        self.assertEqual(state['selected'], self.baseline)
        self.assertNotIn('backup', self.names())
        self.assertNotIn('stop_writers', self.names())
        self.assertNotIn('migrate', self.names())
        self.assertEqual(self.runtime.state_file.stat().st_mode & 0o777, 0o600)
        self.mocks['verify_provenance'].assert_not_called()

    def test_same_published_release_does_not_redeploy_local_bootstrap_images(self):
        self.initialize()
        self.runtime.check(apply=True)
        self.assertNotIn('backup', self.names())
        self.assertNotIn('stop_writers', self.names())
        self.assertEqual(self.runtime.status()['selected'], self.baseline)
        self.mocks['verify_provenance'].assert_not_called()

    def test_partial_publication_waits_without_stopping_live_writers(self):
        self.initialize()
        self.mocks['candidate'].side_effect = update.UpdateError('mixed_image_revisions')
        result = self.runtime.check(apply=True)
        self.assertIn(result['status'], ('waiting', 'deferred'))
        self.assertNotIn('backup', self.names())
        self.assertNotIn('stop_writers', self.names())
        self.assertEqual(self.runtime.status()['selected'], self.baseline)

    def test_check_only_does_not_backup_stop_or_migrate(self):
        self.initialize()
        self.available_release()
        self.runtime.check(apply=False)
        self.assertNotIn('backup', self.names())
        self.assertNotIn('stop_writers', self.names())
        self.assertNotIn('migrate', self.names())
        self.assertEqual(self.runtime.status()['selected'], self.baseline)

    def test_changed_release_uses_durable_selection_even_if_already_pulled(self):
        self.initialize()
        self.available_release()
        self.runtime.check(apply=True)
        self.assertIn('migrate', self.names())
        self.assertEqual(self.runtime.status()['selected'], self.next_release)
        self.events.clear()
        self.runtime.check(apply=True)
        self.assertNotIn('migrate', self.names())
        self.assertNotIn('stop_writers', self.names())

    def test_success_orders_fresh_remote_backup_lock_migration_guard_and_restart(self):
        self.initialize()
        self.available_release()
        self.runtime.check(apply=True)
        names = self.names()
        expected = ['backup', 'backup_lock', 'stop_writers', 'migrate', 'guard', 'start_writers', 'verify_apps', 'switch', 'backup_unlock']
        positions = [names.index(name) for name in expected]
        self.assertEqual(positions, sorted(positions))
        self.mocks['migrate'].assert_called_once_with(self.staged)
        self.mocks['guard'].assert_called_once_with(self.staged)
        self.mocks['start_writers'].assert_called_once_with(self.staged)
        self.assertEqual(self.runtime.status()['status'], 'ready')
        self.assertEqual(self.runtime.status()['selected'], self.next_release)

    def test_feature_branch_package_refuses_before_backup_or_outage(self):
        self.initialize()
        self.available_release()
        self.mocks['verify_provenance'].side_effect = update.UpdateError('candidate_not_on_main')
        with self.assertRaises(update.UpdateError):
            self.runtime.check(apply=True)
        self.assertNotIn('backup', self.names())
        self.assertNotIn('stop_writers', self.names())
        self.assertEqual(self.runtime.status()['selected'], self.baseline)

    def test_incompatible_applied_migration_is_rejected_before_backup_or_outage(self):
        self.initialize()
        self.available_release()
        self.mocks['current_ledger'].side_effect = None
        self.mocks['current_ledger'].return_value = [ledger(checksum='c' * 64)]
        with self.assertRaises(update.UpdateError):
            self.runtime.check(apply=True)
        self.assertNotIn('backup', self.names())
        self.assertNotIn('stop_writers', self.names())
        self.assertNotIn('migrate', self.names())

    def test_failed_backup_leaves_live_writers_and_baseline_untouched(self):
        self.initialize()
        self.available_release()
        self.mocks['backup'].side_effect = update.UpdateError('fresh_remote_backup_failed')
        with self.assertRaises(update.UpdateError):
            self.runtime.check(apply=True)
        self.assertNotIn('stop_writers', self.names())
        self.assertNotIn('migrate', self.names())
        self.assertEqual(self.runtime.status()['selected'], self.baseline)

    def fail_update(self, operation='migrate'):
        self.initialize()
        self.available_release()
        original = self.mocks[operation].side_effect
        self.mocks[operation].side_effect = update.UpdateError('fixture_' + operation + '_failed')
        with self.assertRaises(update.UpdateError):
            self.runtime.check(apply=True)
        self.assertEqual(self.runtime.status()['status'], 'blocked')
        self.mocks[operation].side_effect = original
        self.events.clear()
        for operation_mock in self.mocks.values():
            operation_mock.reset_mock()

    def test_failed_maintenance_migration_is_recovered_on_the_previous_release_without_retrying_it(self):
        # Maintenance mode: the candidate's SQL was never applied, so the previous binaries are safe.
        self.fail_update('migrate')
        result = self.runtime.check(apply=True)
        self.assertEqual(result, {'status': 'recovered', 'kept': 'previous', 'revision': REVISION})
        self.mocks['candidate'].assert_not_called()
        self.assertNotIn('backup', self.names())
        self.assertNotIn('migrate', self.names())
        self.assertNotIn('switch', self.names())
        self.assertEqual(self.events[-3:], [('start_writers', (self.bundle,)), ('verify_apps', (self.bundle,)),
                                            ('backup_unlock', ())])
        self.assertIn(('backup_lock', ()), self.events)
        self.assertEqual(self.mocks['verify_apps'].call_args.kwargs, {'fresh': False})
        state = self.runtime.status()
        self.assertEqual(state['status'], 'ready')
        self.assertEqual(state['selected'], self.baseline)
        self.assertNotIn('candidate', state)
        self.assertEqual(state['failed_releases'][NEXT_REVISION]['count'], 1)
        self.assertEqual(state['last_recovery']['kept'], 'previous')
        # The failed release waits for its cool-down instead of being redeployed every five minutes.
        self.events.clear()
        result = self.runtime.check(apply=True)
        self.assertEqual((result['status'], result['reason']), ('waiting', 'failed_release_cooldown'))
        self.assertNotIn('backup', self.names())
        # A newer commit on main is a different release and is tried at once.
        self.mocks['candidate'].return_value = {'revision': 'c' * 40, 'images': self.next_release['images']}
        self.assertEqual(self.runtime.check(apply=True)['status'], 'updated')
        self.assertIn('backup', self.names())

    def test_failed_release_is_retried_after_its_cool_down(self):
        self.fail_update('migrate')
        self.runtime.check(apply=True)
        state = self.runtime.status()
        two_hours_ago = dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=2)
        state['failed_releases'][NEXT_REVISION]['last_failed_at_utc'] = two_hours_ago.isoformat()
        update.write_json(self.runtime.state_file, state)
        self.events.clear()
        self.assertEqual(self.runtime.check(apply=True)['status'], 'updated')

    def test_applied_maintenance_sql_rolls_forward_to_the_candidate(self):
        self.fail_update('verify_apps')
        self.mocks['ledger_via'].side_effect = lambda *args: [ledger(), ledger('20261126_added_column', 'b' * 64)]
        result = self.runtime.check(apply=True)
        self.assertEqual(result, {'status': 'recovered', 'kept': 'candidate', 'revision': NEXT_REVISION})
        self.assertIn(('start_writers', (self.staged,)), self.events)
        self.assertEqual(self.events[-2:], [('switch', (self.staged,)), ('backup_unlock', ())])
        state = self.runtime.status()
        self.assertEqual((state['status'], state['selected']), ('ready', self.next_release))
        self.assertEqual(state['deployed_bundle'], str(self.staged))
        self.assertNotIn('failed_releases', state)

    def test_unfinished_migration_stays_paused_with_growing_backoff(self):
        self.fail_update('migrate')
        self.mocks['ledger_via'].side_effect = lambda *args: [ledger(), ledger('20261126_added_column', 'b' * 64, finished=False)]
        with self.assertRaisesRegex(update.UpdateError, 'unfinished_migration_needs_review'):
            self.runtime.check(apply=True)
        self.assertNotIn('start_writers', self.names())
        state = self.runtime.status()
        self.assertEqual(state['status'], 'blocked')
        self.assertEqual(state['auto_recovery']['attempts'], 1)
        self.assertEqual(state['auto_recovery']['last_error'], 'unfinished_migration_needs_review')
        waited = update.utc(state['auto_recovery']['next_attempt_at_utc']) - update.utc(state['auto_recovery']['last_attempt_at_utc'])
        self.assertEqual(waited, dt.timedelta(minutes=5))
        # Before the backoff expires nothing is touched.
        self.events.clear()
        self.assertEqual(self.runtime.check(apply=True)['reason'], 'recovery_backoff')
        self.assertEqual(self.events, [])
        # The next attempt waits longer.
        state['auto_recovery']['next_attempt_at_utc'] = '2000-01-01T00:00:00+00:00'
        update.write_json(self.runtime.state_file, state)
        with self.assertRaises(update.UpdateError):
            self.runtime.check(apply=True)
        state = self.runtime.status()
        self.assertEqual(state['auto_recovery']['attempts'], 2)
        waited = update.utc(state['auto_recovery']['next_attempt_at_utc']) - update.utc(state['auto_recovery']['last_attempt_at_utc'])
        self.assertEqual(waited, dt.timedelta(minutes=15))

    def test_recovery_waits_for_a_running_backup_without_touching_containers(self):
        self.fail_update('migrate')
        self.mocks['backup_lock'].side_effect = update.UpdateError('backup_in_progress_retry_later')
        with self.assertRaisesRegex(update.UpdateError, 'backup_in_progress_retry_later'):
            self.runtime.check(apply=True)
        self.assertEqual([name for name in self.names() if name != 'backup_lock'], [])
        state = self.runtime.status()
        self.assertEqual((state['status'], state['auto_recovery']['last_error']), ('blocked', 'backup_in_progress_retry_later'))

    def test_partially_applied_maintenance_sql_is_never_guessed(self):
        self.fail_update('migrate')
        self.mocks['expected_migrations'].side_effect = lambda *args: {
            '0_initial': 'a' * 64, '20261126_added_column': 'b' * 64, '20261127_index': 'c' * 64}
        state = self.runtime.status()
        state['migration_plan'] = {'mode': 'maintenance', 'pending': ['20261126_added_column', '20261127_index']}
        update.write_json(self.runtime.state_file, state)
        self.mocks['ledger_via'].side_effect = lambda *args: [ledger(), ledger('20261126_added_column', 'b' * 64)]
        with self.assertRaisesRegex(update.UpdateError, 'unfinished_migration_needs_review'):
            self.runtime.check(apply=True)
        self.assertNotIn('start_writers', self.names())

    def test_interrupted_rolling_update_adopts_a_candidate_that_already_runs_healthily(self):
        # The 2026-12-17 incident: every container ran the candidate, only the bookkeeping was left behind.
        self.fail_update('verify_apps')
        state = self.runtime.status()
        state.update(status='rolling', migration_plan={'mode': 'rolling', 'pending': []})
        state.pop('reason')
        update.write_json(self.runtime.state_file, state)
        self.mocks['adoptable'].side_effect = lambda bundle: bundle == self.staged
        self.assertEqual(self.runtime.check(apply=False),
                         {'status': 'recovery_pending', 'reason': 'interrupted_rolling'})
        self.assertEqual(self.runtime.check(apply=True)['kept'], 'candidate')
        self.mocks['ledger_via'].assert_not_called()
        state = self.runtime.status()
        self.assertEqual((state['status'], state['selected']), ('ready', self.next_release))
        self.assertEqual(state['last_recovery']['reason'], 'interrupted_rolling')

    def test_rolling_failure_returns_to_the_previous_release_when_the_candidate_is_not_whole(self):
        self.fail_update('verify_apps')
        state = self.runtime.status()
        state.update(migration_plan={'mode': 'rolling', 'pending': ['20261126_added_column']},
                     rolling_unaccepted=['spare-api'])
        update.write_json(self.runtime.state_file, state)
        self.runtime._stores = None
        self.mocks['service_containers'].side_effect = lambda role, **kwargs: (
            [{'Id': role + '-1'}] if role in update.DATASTORES else [])
        self.assertEqual(self.runtime.check(apply=True)['kept'], 'previous')
        self.assertEqual(self.runtime._rolling_unaccepted, {'spare-api'})
        self.assertIn('cleanup_rolling', self.names())
        self.assertEqual(set(self.runtime._stores), {'mariadb-1', 'mongo-1', 'redis-1', 'minio-1'})
        self.assertNotIn('rolling_unaccepted', self.runtime.status())

    def test_rolling_failure_with_unfinished_online_sql_restores_service_then_pauses(self):
        self.fail_update('migrate')
        state = self.runtime.status()
        state['migration_plan'] = {'mode': 'rolling', 'pending': ['20261126_added_column']}
        update.write_json(self.runtime.state_file, state)
        self.mocks['ledger_via'].side_effect = lambda *args: [ledger(), ledger('20261126_added_column', 'b' * 64, finished=False)]
        with self.assertRaisesRegex(update.UpdateError, 'unfinished_migration_needs_review'):
            self.runtime.check(apply=True)
        # Online SQL keeps the previous binaries safe: service comes back even though updates stay paused.
        self.assertIn(('start_writers', (self.bundle,)), self.events)
        self.assertEqual(self.runtime.status()['status'], 'blocked')

    def test_recovery_refuses_a_candidate_bundle_outside_the_releases(self):
        self.fail_update('migrate')
        state = self.runtime.status()
        state['candidate_bundle'] = str(self.root)
        update.write_json(self.runtime.state_file, state)
        with self.assertRaisesRegex(update.UpdateError, 'unexpected_candidate_bundle'):
            self.runtime.check(apply=True)
        self.assertNotIn('start_writers', self.names())

    def test_recovery_failure_is_recorded_even_for_non_update_errors(self):
        self.fail_update('migrate')
        self.mocks['start_writers'].side_effect = OSError('fixture_socket')
        with self.assertRaises(OSError):
            self.runtime.check(apply=True)
        self.assertEqual(self.runtime.status()['auto_recovery']['last_error'], 'OSError')

    def test_recovery_without_a_staged_candidate_keeps_the_previous_release(self):
        self.fail_update('migrate')
        state = self.runtime.status()
        for key in ('candidate', 'candidate_bundle', 'migration_plan'):
            state.pop(key)
        update.write_json(self.runtime.state_file, state)
        self.mocks['adoptable'].side_effect = AssertionError('nothing to adopt')
        self.assertEqual(self.runtime.check(apply=True), {'status': 'recovered', 'kept': 'previous', 'revision': REVISION})
        self.assertIsNone(self.runtime.status()['last_recovery']['failed_revision'])

    def test_initialization_cannot_clear_failure_block(self):
        self.initialize()
        blocked = self.runtime.status()
        blocked['status'] = 'blocked'
        update.write_json(self.runtime.state_file, blocked)
        with self.assertRaises(update.UpdateError):
            self.runtime.initialize()
        self.assertEqual(self.runtime.status()['status'], 'blocked')

    def test_failed_guard_never_starts_new_writers(self):
        self.initialize()
        self.available_release()
        self.mocks['guard'].side_effect = update.UpdateError('checksum_guard_failed')
        with self.assertRaises(update.UpdateError):
            self.runtime.check(apply=True)
        self.assertNotIn('start_writers', self.names())
        self.assertNotIn('switch', self.names())
        self.assertEqual(self.runtime.status()['status'], 'blocked')

    def test_failed_startup_stops_new_writers_and_preserves_block(self):
        self.initialize()
        self.available_release()
        self.mocks['verify_apps'].side_effect = update.UpdateError('listeners_not_ready')
        with self.assertRaises(update.UpdateError):
            self.runtime.check(apply=True)
        names = self.names()
        self.assertIn('start_writers', names)
        later_stops = [i for i, name in enumerate(names) if name == 'stop_writers' and i > names.index('start_writers')]
        self.assertTrue(later_stops)
        self.assertNotIn('switch', names)
        self.assertEqual(self.runtime.status()['status'], 'blocked')

class ProductionAdaptersTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.root.chmod(0o700)
        self.releases = self.root / 'releases'
        self.releases.mkdir(mode=0o700)
        self.bundle = self.releases / 'existing' / 'bundle'
        self.bundle.mkdir(mode=0o700, parents=True)
        self.runtime = update.Updater(state_dir=self.root / 'state', current=self.root / 'current', releases=self.releases)
        self.raw_files = {}
        for name in ('.env', 'application.env', '.relay.env', 'mariadb.env', 'minio.env', 'cloudflared.env'):
            data = ("FIXTURE_RAW='private-$-#-\\n-value'\nLITERAL=$(never-execute)\nFILE=" + name + '\n').encode()
            self.raw_files[name] = data
            path = self.bundle / name
            path.write_bytes(data)
            path.chmod(0o600)
        for name in update.FILES:
            path = self.bundle / name
            path.write_text('{}\n')
            path.chmod(0o600)
        patcher = mock.patch.object(self.runtime.runner, 'run', side_effect=AssertionError('Unexpected external process in offline test'))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_staging_copies_private_configuration_byte_for_byte(self):
        release = {'revision': NEXT_REVISION, 'images': IMAGES}
        before, candidate_config = configuration(), configuration(IMAGES)
        with mock.patch.object(self.runtime, 'render', side_effect=[before, candidate_config]), \
                mock.patch.object(self.runtime, 'schema') as schema:
            staged = self.runtime.stage(self.bundle, release)
        self.assertNotEqual(staged, self.bundle)
        self.assertEqual(staged.parent.parent, self.releases)
        for name, data in self.raw_files.items():
            with self.subTest(file=name):
                self.assertEqual((self.bundle / name).read_bytes(), data)
                self.assertEqual((staged / name).read_bytes(), data)
                self.assertEqual((staged / name).stat().st_mode & 0o777, 0o600)
        overlay = json.loads((staged / 'compose.update.yml').read_text())
        self.assertEqual(set(overlay['services']), {*ROLES, 'prisma-migrate'})
        self.assertEqual(overlay['services']['prisma-migrate']['image'], IMAGES['api'])
        self.assertEqual(overlay['services']['api']['image'], IMAGES['api'])
        self.assertIn('-f compose.update.yml', (staged / 'gmod-prodctl').read_text())
        self.assertEqual((staged / 'compose.update.yml').stat().st_mode & 0o777, 0o600)
        schema.assert_called_once_with(staged, IMAGES['api'])

    def test_staging_refuses_symlinks_in_private_bundle(self):
        outside = self.root / 'outside-secret'
        outside.write_bytes(b'never-copy')
        (self.bundle / 'linked-private-file').symlink_to(outside)
        with mock.patch.object(self.runtime, 'render') as render, self.assertRaises(update.UpdateError):
            self.runtime.stage(self.bundle, {'revision': REVISION, 'images': IMAGES})
        render.assert_not_called()
        self.assertEqual(outside.read_bytes(), b'never-copy')

    def test_migration_uses_staged_compose_service_once_without_pulling_or_dependencies(self):
        with mock.patch.object(self.runtime, 'docker', return_value=b''), \
                mock.patch.object(self.runtime, 'compose', return_value=b'') as compose:
            self.runtime.migrate(self.bundle)
        arguments = compose.call_args.args
        self.assertEqual(arguments[0], self.bundle)
        self.assertEqual(arguments[-1], 'prisma-migrate')
        self.assertIn('--rm', arguments)
        self.assertIn('--no-deps', arguments)
        self.assertEqual(arguments[arguments.index('--pull') + 1], 'never')
        compose.assert_called_once()

    def test_concurrent_migration_is_refused_before_starting_one(self):
        with mock.patch.object(self.runtime, 'docker', return_value=b'existing-migration\n'), \
                mock.patch.object(self.runtime, 'compose') as compose, self.assertRaises(update.UpdateError):
            self.runtime.migrate(self.bundle)
        compose.assert_not_called()

    def test_checksum_guard_uses_candidate_api_and_never_old_running_container(self):
        with mock.patch.object(self.runtime, 'compose', return_value=b'') as compose:
            self.runtime.guard(self.bundle)
        arguments = compose.call_args.args
        self.assertEqual(arguments[0], self.bundle)
        self.assertEqual(arguments[-2:], ('api', 'scripts/swarm-migration-status.ts'))
        self.assertIn('--no-deps', arguments)
        self.assertEqual(arguments[arguments.index('--pull') + 1], 'never')

    def test_starting_writers_leaves_datastores_and_tunnel_untouched(self):
        with mock.patch.object(self.runtime, 'compose', return_value=b'') as compose:
            self.runtime.start_writers(self.bundle)
        arguments = compose.call_args.args
        self.assertEqual(arguments[-3:], ROLES)
        self.assertIn('--no-deps', arguments)
        self.assertEqual(arguments[arguments.index('--pull') + 1], 'never')
        for service in ('mariadb', 'mongo', 'redis', 'minio', 'traefik', 'cloudflared'):
            self.assertNotIn(service, arguments)

    def test_backup_rejects_stale_prepared_or_unverified_success_marker(self):
        backup_root = self.root / 'backup'
        backup_root.mkdir(mode=0o700)
        valid = {'status': 'success', 'stage': 'complete', 'prepare_only': False,
                 'started_at_utc': '2026-11-26T10:00:01+00:00', 'snapshot_id': 'd' * 64}
        variants = {
            'old_success': dict(valid, started_at_utc='2026-11-25T00:00:00+00:00'),
            'prepared_only': dict(valid, prepare_only=True),
            'export_only': dict(valid, status='prepared'),
            'missing_snapshot': {key: value for key, value in valid.items() if key != 'snapshot_id'},
            'upload_not_checked': dict(valid, stage='check'),
        }
        for reason, marker in variants.items():
            (backup_root / 'last-success.json').write_text(json.dumps(marker))
            with self.subTest(reason=reason), mock.patch.object(update, 'BACKUP', backup_root), \
                    mock.patch.object(update, 'now', return_value='2026-11-26T10:00:00+00:00'), \
                    mock.patch.object(self.runtime.runner, 'run', return_value=b''), \
                    self.assertRaises(update.UpdateError):
                self.runtime.backup()

    def test_backup_requires_new_completed_offsite_snapshot(self):
        backup_root = self.root / 'backup'
        backup_root.mkdir(mode=0o700)
        marker = {'status': 'success', 'stage': 'complete', 'prepare_only': False,
                  'started_at_utc': '2026-11-26T10:00:01+00:00', 'snapshot_id': 'd' * 64}
        (backup_root / 'last-success.json').write_text(json.dumps(marker))
        with mock.patch.object(update, 'BACKUP', backup_root), \
                mock.patch.object(update, 'now', return_value='2026-11-26T10:00:00+00:00'), \
                mock.patch.object(self.runtime.runner, 'run', return_value=b'') as run:
            self.runtime.backup()
        self.assertEqual(run.call_args.args[0], ['/usr/local/sbin/gmod-plakar-backup', '--run'])

    def release(self, name, digit, live=False):
        bundle = self.bundle if live else self.releases / name / 'bundle'
        bundle.mkdir(mode=0o700, parents=True, exist_ok=True)
        images = {role: REPOSITORIES[role] + '@sha256:' + digit * 64 for role in ROLES}
        update.write_json(bundle / 'compose.update.yml', {'services': {
            **{role: {'image': image} for role, image in images.items()}, 'prisma-migrate': {'image': images['api']}}})
        return images

    def test_pruning_keeps_live_and_two_previous_releases_and_never_forces(self):
        (self.root / 'current').symlink_to(self.bundle, target_is_directory=True)
        live = self.release('existing', '1', live=True)
        oldest = self.release('update-20261201T000000Z-aaaaaaaa', '2')
        previous = [self.release('update-20261210T000000Z-bbbbbbbb', '3'),
                    self.release('update-20261220T000000Z-cccccccc', '4')]
        stale = REPOSITORIES['api'] + '@sha256:' + '5' * 64
        listed = [(reference, '<none>') for images in (live, oldest, *previous) for reference in images.values()]
        listed += [(stale, '<none>'), (REPOSITORIES['api'] + '@sha256:' + '6' * 64, 'latest'), ('mariadb@sha256:' + '7' * 64, '<none>')]
        output = '\n'.join(json.dumps({'Repository': reference.split('@')[0], 'Digest': reference.split('@')[1], 'Tag': tag})
                           for reference, tag in listed).encode()
        removed = []

        def docker(*args, **options):
            if args[:2] == ('image', 'rm'):
                self.assertEqual(options, {'check': False})
                removed.append(args[2])
            return output if args[:2] == ('image', 'ls') else b''

        with mock.patch.object(self.runtime, 'docker', side_effect=docker):
            self.runtime.prune_images()
        self.assertCountEqual(removed, [*oldest.values(), stale])

    def test_candidate_frees_old_images_before_measuring_free_space(self):
        order = []
        with mock.patch.object(self.runtime, 'prune_images', side_effect=lambda: order.append('prune')), \
                mock.patch.object(update.shutil, 'disk_usage',
                                  side_effect=lambda path: order.append('measure') or mock.Mock(free=0)), \
                self.assertRaisesRegex(update.UpdateError, 'insufficient_free_space_for_update'):
            self.runtime.candidate()
        self.assertEqual(order, ['prune', 'measure'])

class ProvenanceTests(unittest.TestCase):
    def setUp(self):
        self.runtime = update.Updater()
        self.release = {'revision': NEXT_REVISION, 'images': IMAGES}
        self.state = {'baseline_only': False, 'selected': {'revision': REVISION, 'images': IMAGES}}

    @staticmethod
    def comparison(base, status='ahead'):
        return {'status': status, 'merge_base_commit': {'sha': base}}

    def test_compare_queries_current_monorepo_with_read_only_bounded_response(self):
        payload = self.comparison(NEXT_REVISION)
        response = io.BytesIO(json.dumps(payload).encode())
        with mock.patch.object(update.urllib.request, 'urlopen', return_value=response) as open_url:
            self.assertEqual(self.runtime.github_compare(NEXT_REVISION, 'main'), payload)
        request = open_url.call_args.args[0]
        self.assertEqual(request.get_method(), 'GET')
        self.assertEqual(request.full_url, 'https://api.github.com/repos/gmod-integration/gmod-integration-monorepo/compare/' + NEXT_REVISION + '...main')
        self.assertIsNone(request.data)
        self.assertEqual(open_url.call_args.kwargs['timeout'], 20)

    def test_unavailable_provenance_never_authorizes_candidate(self):
        with mock.patch.object(update.urllib.request, 'urlopen', side_effect=OSError('private network diagnostic')):
            with self.assertRaises(update.UpdateError) as raised:
                self.runtime.github_compare(NEXT_REVISION, 'main')
        self.assertEqual(str(raised.exception), 'github_provenance_unavailable')

    def test_candidate_on_main_and_forward_of_deployed_revision_is_accepted(self):
        with mock.patch.object(self.runtime, 'github_compare', side_effect=[
                self.comparison(NEXT_REVISION), self.comparison(REVISION)]) as compare:
            self.runtime.verify_provenance(self.release, self.state)
        self.assertEqual(compare.call_args_list, [mock.call(NEXT_REVISION, 'main'), mock.call(REVISION, NEXT_REVISION)])

    def test_baseline_checks_main_provenance_without_requiring_custom_bootstrap_ancestry(self):
        self.state['baseline_only'] = True
        with mock.patch.object(self.runtime, 'github_compare', return_value=self.comparison(NEXT_REVISION)) as compare:
            self.runtime.verify_provenance(self.release, self.state)
        compare.assert_called_once_with(NEXT_REVISION, 'main')

    def test_feature_branch_or_unverifiable_merge_base_is_refused(self):
        for comparison in (self.comparison(REVISION, 'diverged'),
                           self.comparison(REVISION, 'behind'),
                           self.comparison(REVISION, 'ahead'), {}):
            with self.subTest(comparison=comparison), \
                    mock.patch.object(self.runtime, 'github_compare', return_value=comparison), \
                    self.assertRaises(update.UpdateError):
                self.runtime.verify_provenance(self.release, self.state)

    def test_older_package_on_main_cannot_downgrade_previously_deployed_code(self):
        with mock.patch.object(self.runtime, 'github_compare', side_effect=[
                self.comparison(NEXT_REVISION), self.comparison(NEXT_REVISION, 'behind')]), \
                self.assertRaises(update.UpdateError):
            self.runtime.verify_provenance(self.release, self.state)

    def test_identical_commit_is_valid_when_only_image_digest_was_rebuilt(self):
        self.release['revision'] = REVISION
        with mock.patch.object(self.runtime, 'github_compare', return_value=self.comparison(REVISION, 'identical')):
            self.runtime.verify_provenance(self.release, self.state)


class CandidateAcceptanceTests(unittest.TestCase):
    def setUp(self):
        self.runtime = update.Updater()
        self.runtime._stores = {}
        self.clock = 0
        self.polls = 0
        self.log_bytes = b'[ready] Ready on main with 100 guilds\n'
        self.changed_ids_at = None
        self.rows = []
        for role, count in COUNTS.items():
            for number in range(count):
                self.rows.append({'Id': role + str(number + 1),
                                  'Config': {'Image': IMAGES[role], 'Labels': {'com.docker.compose.service': role}},
                                  'State': {'Running': True, 'StartedAt': '2026-11-26T10:00:00Z'},
                                  'RestartCount': 0})
        self.listener_calls = []
        self.fail_listener = None
        self.headers = {'Access-Control-Allow-Origin': 'https://gmod-integration.com',
                        'Access-Control-Allow-Credentials': 'true'}

        class Response:
            def __init__(response, path):
                response.status = 200 if path == '/v6' else 401

            def read(response, limit):
                return b'{"version":"v6"}'

            def getheader(response, name):
                return self.headers.get(name)

        class Connection:
            def __init__(connection, *args, **kwargs):
                connection.path = None

            def request(connection, method, path, headers):
                self.assertEqual(method, 'GET')
                connection.path = path

            def getresponse(connection):
                return Response(connection.path)

            def close(connection):
                pass

        def rows():
            result = copy.deepcopy(self.rows)
            if self.changed_ids_at is not None and self.clock >= self.changed_ids_at:
                result[0]['Id'] += '-replacement'
            return result

        def docker(*arguments, **kwargs):
            if arguments[0] == 'ps':
                return ('\n'.join(item['Id'] for item in rows()) + '\n').encode()
            if arguments[0] == 'inspect':
                self.polls += 1
                return json.dumps(rows()).encode()
            if arguments[0] == 'logs':
                return self.log_bytes
            raise AssertionError('Unexpected Docker call in acceptance fixture: ' + repr(arguments))

        def listener(container, port):
            self.listener_calls.append((container, port))
            if container == self.fail_listener:
                raise update.UpdateError('candidate_replica_listener_failed')

        def sleep(seconds):
            self.clock += seconds

        patches = [
            mock.patch.object(self.runtime, 'docker', side_effect=docker),
            mock.patch.object(self.runtime, 'listener', side_effect=listener),
            mock.patch.object(self.runtime, 'render', return_value=configuration(IMAGES)),
            mock.patch.object(update.time, 'monotonic', side_effect=lambda: self.clock),
            mock.patch.object(update.time, 'sleep', side_effect=sleep),
            mock.patch('http.client.HTTPConnection', Connection),
        ]
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_main_ready_log_and_every_replica_listener_must_remain_stable_for_five_seconds(self):
        self.runtime.verify_apps(Path('/fixture/bundle'))
        self.assertGreaterEqual(self.clock, 5)
        self.assertGreaterEqual(self.polls, 3)
        self.assertEqual(set(self.listener_calls), {
            ('api1', 53136), ('api2', 53136), ('websocket1', 53139), ('websocket2', 53139)})
        self.assertTrue(all(self.listener_calls.count(pair) >= 3 for pair in set(self.listener_calls)))

    def test_generic_or_custom_bot_ready_message_does_not_authorize_release(self):
        self.log_bytes = b'Discord Ready\nReady on custom guild fixture\n'
        with self.assertRaises(update.UpdateError):
            self.runtime.verify_apps(Path('/fixture/bundle'))
        self.assertGreaterEqual(self.clock, 90)

    def test_one_failed_replica_is_not_hidden_by_healthy_load_balanced_endpoint(self):
        self.fail_listener = 'api2'
        with self.assertRaises(update.UpdateError):
            self.runtime.verify_apps(Path('/fixture/bundle'))
        self.assertIn(('api2', 53136), self.listener_calls)

    def test_container_replacement_restarts_five_second_stability_window(self):
        self.changed_ids_at = 4
        self.runtime.verify_apps(Path('/fixture/bundle'))
        self.assertGreaterEqual(self.clock, 9)
        self.assertIn(('api1-replacement', 53136), self.listener_calls)

    def test_old_image_or_restarted_container_never_counts_as_healthy_candidate(self):
        for change in ('old_image', 'restart'):
            saved = copy.deepcopy(self.rows)
            if change == 'old_image':
                self.rows[0]['Config']['Image'] = 'fixture/old-api@sha256:' + 'f' * 64
            else:
                self.rows[0]['RestartCount'] = 1
            self.clock = 0
            with self.subTest(change=change), self.assertRaises(update.UpdateError):
                self.runtime.verify_apps(Path('/fixture/bundle'))
            self.rows = saved

    def test_recovery_accepts_established_replicas_but_never_a_restarting_one(self):
        self.rows[0]['RestartCount'] = 3
        self.runtime.verify_apps(Path('/fixture/bundle'), fresh=False)
        self.rows[0]['State']['Restarting'] = True
        self.clock = 0
        with self.assertRaises(update.UpdateError):
            self.runtime.verify_apps(Path('/fixture/bundle'), fresh=False)

    def test_recovery_accepts_an_established_discord_whose_ready_line_rotated_out(self):
        self.log_bytes = b'[DISCORD] Updated custom status\n'
        self.runtime.verify_apps(Path('/fixture/bundle'), fresh=False)
        for row in self.rows:
            row['State']['StartedAt'] = update.now()
        self.clock = 0
        with self.assertRaises(update.UpdateError):
            self.runtime.verify_apps(Path('/fixture/bundle'), fresh=False)
        self.clock = 0
        with self.assertRaises(update.UpdateError):
            self.runtime.verify_apps(Path('/fixture/bundle'))


class RecoveryHelpersTests(unittest.TestCase):
    def setUp(self):
        self.runtime = update.Updater()
        self.at = dt.datetime(2026, 12, 21, 12, tzinfo=dt.timezone.utc)

    def test_timestamps_from_docker_and_state_parse_as_utc(self):
        for value in ('2026-12-19T18:55:33.222149218Z', '2026-12-19T18:55:33Z', '2026-12-19T18:55:33.5+00:00'):
            with self.subTest(value=value):
                self.assertEqual(update.utc(value), dt.datetime(2026, 12, 19, 18, 55, 33, tzinfo=dt.timezone.utc))
        for value in (None, '', '2026-12-19 18:55:33', '2026-12-19T18:55:33+02:00'):
            with self.subTest(value=value), self.assertRaisesRegex(update.UpdateError, 'invalid_timestamp'):
                update.utc(value)

    def test_failed_release_cool_down_grows_and_caps_at_a_day(self):
        self.assertIsNone(update.release_retry_at({}, 'a' * 40, self.at))
        for count, hours in ((1, 1), (2, 4), (3, 24), (9, 24)):
            state = {'failed_releases': {'a' * 40: {'count': count, 'last_failed_at_utc': self.at.isoformat()}}}
            with self.subTest(count=count):
                self.assertEqual(update.release_retry_at(state, 'a' * 40, self.at),
                                 (self.at + dt.timedelta(hours=hours)).isoformat())
                self.assertIsNone(update.release_retry_at(state, 'a' * 40, self.at + dt.timedelta(hours=hours)))

    def test_failed_releases_count_repeats_and_keep_only_the_most_recent(self):
        state = {}
        update.record_failed_release(state, 'a' * 40, 'rolling_failed', self.at)
        update.record_failed_release(state, 'a' * 40, 'rolling_failed', self.at)
        self.assertEqual(state['failed_releases']['a' * 40]['count'], 2)
        for index in range(update.FAILED_RELEASES_KEPT + 5):
            update.record_failed_release(state, format(index, '040x'), 'x', self.at + dt.timedelta(minutes=index + 1))
        self.assertEqual(len(state['failed_releases']), update.FAILED_RELEASES_KEPT)
        self.assertNotIn('a' * 40, state['failed_releases'])
        self.assertIn(format(update.FAILED_RELEASES_KEPT + 4, '040x'), state['failed_releases'])

    def test_ledger_is_read_by_a_one_off_container_of_the_given_bundle(self):
        with mock.patch.object(self.runtime, 'compose', return_value=json.dumps([ledger()]).encode()) as compose:
            self.assertEqual(self.runtime.ledger_via(Path('/fixture/bundle')), [ledger()])
        args = compose.call_args.args
        self.assertEqual(args[:2], (Path('/fixture/bundle'), 'run'))
        self.assertIn('gmod-production-update-guard', args)
        self.assertEqual(args[-1], update.LEDGER_SCRIPT)

    def test_leftover_update_tasks_are_removed_only_when_they_are_ours(self):
        owned = {'Id': 'task-1', 'Config': {'Labels': {'com.docker.compose.project': 'gmod-production',
                                                      'com.docker.compose.oneoff': 'True'}}}
        calls = []

        def docker(*args, **kwargs):
            calls.append(args)
            if args[0] == 'ps':
                return b'task-1\n' if inventory else b''
            if args[0] == 'inspect':
                return json.dumps(inventory).encode()
            return b''

        with mock.patch.object(self.runtime, 'docker', side_effect=docker):
            inventory = []
            self.runtime.remove_update_tasks()
            self.assertEqual([c[0] for c in calls], ['ps'])
            calls.clear()
            inventory = [owned]
            self.runtime.remove_update_tasks()
            self.assertEqual(calls[-1], ('rm', '--force', 'task-1'))
            inventory = [dict(owned, Config={'Labels': {'com.docker.compose.project': 'unrelated',
                                                       'com.docker.compose.oneoff': 'True'}})]
            with self.assertRaisesRegex(update.UpdateError, 'refuse_unowned_update_task'):
                self.runtime.remove_update_tasks()

    def test_a_bundle_is_adoptable_only_when_the_live_runtime_matches_it(self):
        with mock.patch.object(self.runtime, 'runtime', return_value={}) as runtime:
            self.assertTrue(self.runtime.adoptable(Path('/fixture/bundle')))
        runtime.assert_called_once_with(Path('/fixture/bundle'))
        with mock.patch.object(self.runtime, 'runtime', side_effect=update.UpdateError('running_image_differs_from_bundle')):
            self.assertFalse(self.runtime.adoptable(Path('/fixture/bundle')))


class RenderedEnvironmentTests(unittest.TestCase):
    def test_compose_escaped_single_dollar_matches_original_runtime_secret(self):
        self.assertTrue(update.environment_matches_rendered(
            {'SECRET': 'fixture$$literal#secret'}, {'SECRET': 'fixture$literal#secret'}))

    def test_consecutive_runtime_dollars_require_exact_rendered_dollar_count(self):
        self.assertTrue(update.environment_matches_rendered(
            {'SECRET': 'fixture$$$$literal'}, {'SECRET': 'fixture$$literal'}))
        self.assertFalse(update.environment_matches_rendered(
            {'SECRET': 'fixture$$$$literal'}, {'SECRET': 'fixture$literal'}))

    def test_real_secret_change_is_refused_despite_matching_dollar_pattern(self):
        self.assertFalse(update.environment_matches_rendered(
            {'SECRET': 'original$$secret'}, {'SECRET': 'changed$secret'}))

    def test_actual_runtime_values_are_never_unescaped_or_interpolated(self):
        self.assertFalse(update.environment_matches_rendered(
            {'SECRET': 'fixture$$literal'}, {'SECRET': 'fixture$$literal'}))
        self.assertTrue(update.environment_matches_rendered(
            {'SECRET': '$${UNEXPANDED}'}, {'SECRET': '${UNEXPANDED}'}))

    def test_unset_environment_is_distinct_from_explicit_empty_value(self):
        self.assertTrue(update.environment_matches_rendered({'UNSET': None}, {}))
        self.assertFalse(update.environment_matches_rendered({'UNSET': None}, {'UNSET': ''}))
        self.assertTrue(update.environment_matches_rendered({'EMPTY': ''}, {'EMPTY': ''}))
        self.assertFalse(update.environment_matches_rendered({'EMPTY': ''}, {}))

    def test_rendered_scalar_values_match_only_their_exact_runtime_string(self):
        self.assertTrue(update.environment_matches_rendered({'PORT': 6379}, {'PORT': '6379'}))
        self.assertFalse(update.environment_matches_rendered({'PORT': 6379}, {'PORT': '06379'}))


if __name__ == '__main__':
    unittest.main()
