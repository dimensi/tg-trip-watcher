import unittest
from unittest.mock import call, patch

import deploy_coolify as deploy


class DeploymentTest(unittest.TestCase):
    def setUp(self):
        self.sha = 'a' * 40
        self.enterContext(patch.dict('os.environ', COOLIFY_APP_UUID='bot', GITHUB_SHA=self.sha))
        self.enterContext(patch.object(deploy.time, 'sleep'))
        self.app = dict(uuid='bot', build_pack='dockerimage', docker_registry_image_name=deploy.IMAGE,
                        settings=dict(is_consistent_container_name_enabled=True, is_auto_deploy_enabled=False))
        self.healthy = dict(self.app, docker_registry_image_tag=self.sha, status='running:healthy')
        self.started = [self.app, {}, {'deployments': [{'deployment_uuid': 'd'}]}]
        self.api = self.enterContext(patch.object(deploy, 'api'))

    def test_waits_for_deployment_and_health(self):
        self.api.side_effect = self.started + [
            {'status': 'in_progress'}, {'status': 'finished'},
            dict(self.healthy, status='running:starting'), self.healthy]
        deploy.main()
        self.assertEqual(self.api.call_args_list, [
            call('applications/bot'),
            call('applications/bot', 'PATCH', {'docker_registry_image_tag': self.sha}),
            call('deploy', 'POST', {'uuid': 'bot'}),
            call('deployments/d'), call('deployments/d'),
            call('applications/bot'), call('applications/bot')])

    def test_no_unsafe_replacement(self):
        for change in [dict(uuid='other'), dict(docker_registry_image_name='other'),
                       dict(settings=dict(is_consistent_container_name_enabled=False)),
                       dict(settings=dict(is_consistent_container_name_enabled=True, is_auto_deploy_enabled=True))]:
            with self.subTest(change=change):
                self.api.reset_mock()
                self.api.return_value = dict(self.app, **change)
                with self.assertRaisesRegex(RuntimeError, 'unsafe'):
                    deploy.main()
                self.api.assert_called_once_with('applications/bot')

    def test_no_retry_after_failure(self):
        self.api.side_effect = self.started + [{'status': 'failed'}]
        with self.assertRaisesRegex(RuntimeError, 'failed'):
            deploy.main()
        self.assertEqual(self.api.call_count, 4)

    def test_wrong_revision_never_healthy(self):
        self.api.side_effect = self.started + [{'status': 'finished'}, dict(self.healthy, docker_registry_image_tag='latest')]
        with self.assertRaisesRegex(RuntimeError, 'image changed'):
            deploy.main()

    def test_health_timeout(self):
        self.api.side_effect = self.started + [{'status': 'finished'}] + [dict(self.healthy, status='exited')] * 36
        with self.assertRaisesRegex(RuntimeError, 'health'):
            deploy.main()


if __name__ == '__main__':
    unittest.main()
