import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import deploy_home as deploy


class DeploymentTest(unittest.TestCase):
    def setUp(self):
        self.run = dict(id=14, run_number=7, run_attempt=2, head_sha='a' * 40,
                        status='completed', conclusion='success', event='push', head_branch='main',
                        head_repository={'full_name': deploy.REPO}, path='.github/workflows/deploy.yml')
        self.artifact = {'name': 'coolify-2-' + 'b' * 64, 'expired': False}
        self.api = {
            deploy.WORKFLOW: {'workflow_runs': [self.run]},
            'actions/runs/14/artifacts': {'artifacts': [self.artifact]},
            'git/ref/heads/main': {'object': {'sha': self.run['head_sha']}},
        }
        self.enterContext(patch.object(deploy, 'github', side_effect=self.api.__getitem__))

    def test_gate(self):
        for key, value in [('event', 'pull_request'), ('head_branch', 'other'), ('status', 'in_progress'),
                           ('conclusion', 'failure'), ('head_repository', {'full_name': 'fork/repo'}),
                           ('path', '.github/workflows/ci.yml'), ('run_attempt', 3)]:
            with self.subTest(key=key), patch.dict(self.run, {key: value}):
                self.assertIsNone(deploy.release([0, 0]))
        for bad in [{'expired': True}, {'name': 'coolify-2-bad'}, {'name': 'other'}]:
            with patch.dict(self.artifact, bad):
                self.assertIsNone(deploy.release([0, 0]))
        self.assertIsNone(deploy.release([7, 2]))
        self.assertIsNone(deploy.release([8, 1]))
        self.api['git/ref/heads/main']['object']['sha'] = 'c' * 40
        self.assertIsNone(deploy.release([0, 0]))

    def host(self, result):
        state = Path(self.enterContext(tempfile.TemporaryDirectory())) / 'deploy.json'
        self.enterContext(patch.object(deploy, 'STATE', state))
        self.enterContext(patch.dict('os.environ', COOLIFY_APP_UUID='bot'))
        docker = self.enterContext(patch.object(deploy, 'docker', return_value='bot'))
        self.enterContext(patch.object(deploy, 'current', return_value=False))
        self.enterContext(patch.object(deploy, 'ready'))
        app = dict(uuid='bot', build_pack='dockerimage', docker_registry_image_name=deploy.IMAGE,
                   settings={'is_consistent_container_name_enabled': True})
        api = self.enterContext(patch.object(deploy, 'coolify', side_effect=[
            app, {}, {'deployments': [{'deployment_uuid': 'd'}]}, {'status': result}]))
        return state, docker, api

    def test_once(self):
        state, docker, api = self.host('finished')
        deploy.main()
        deploy.main()
        api.assert_any_call('applications/bot', 'PATCH', {'docker_registry_image_tag': 'a' * 40})
        api.assert_any_call('deploy', 'POST', {'uuid': 'bot'})
        self.assertEqual((api.call_count, docker.call_count), (4, 1))
        self.assertEqual(json.loads(state.read_text()), {
            'run': [7, 2], 'sha': 'a' * 40, 'digest': 'sha256:' + 'b' * 64, 'status': 'ready'})

    def test_no_restart_loop(self):
        state, _, api = self.host('failed')
        with self.assertRaisesRegex(RuntimeError, 'failed'):
            deploy.main()
        deploy.main()
        self.assertEqual(api.call_count, 4)
        self.assertEqual(json.loads(state.read_text())['status'], 'requested')

    def test_no_overlapping_writers(self):
        _, docker, api = self.host('finished')
        docker.return_value = 'bot\nanother'
        with self.assertRaisesRegex(RuntimeError, 'exactly one'):
            deploy.main()
        self.assertEqual(api.call_count, 1)

    def test_wrong_image_never_ready(self):
        with patch.object(deploy, 'docker', side_effect=['id', '["other@sha256:bad"]', 'a' * 40]):
            with self.assertRaisesRegex(RuntimeError, 'differs'):
                deploy.ready('bot', deploy.release([0, 0]))


if __name__ == '__main__':
    unittest.main()
