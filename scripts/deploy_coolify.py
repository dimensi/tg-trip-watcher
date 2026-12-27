"""Deploy the tested SHA through the CI-only Coolify SSH forward."""
import json
import os
import re
import time
import urllib.error
import urllib.request

IMAGE = 'ghcr.io/dimensi/tg-trip-watcher'


def api(path, method='GET', data=None):
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request(
        'http://127.0.0.1:18000/api/v1/' + path, method=method,
        data=json.dumps(data).encode() if data is not None else None,
        headers={'Content-Type': 'application/json', 'Accept': 'application/json'},
    )
    request.add_unredirected_header('Authorization', 'Bearer ' + os.environ['COOLIFY_TOKEN'])
    try:
        with client.open(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f'Coolify returned HTTP {error.code}') from None
    except urllib.error.URLError:
        raise RuntimeError('Coolify API unavailable') from None


def main():
    app = os.environ['COOLIFY_APP_UUID']
    sha = os.environ['GITHUB_SHA']
    if not re.fullmatch('[a-zA-Z0-9_-]+', app) or not re.fullmatch('[a-f0-9]{40}', sha):
        raise ValueError('Invalid release target')
    path = 'applications/' + app
    config = api(path)
    if (config['uuid'] != app or config['build_pack'] != 'dockerimage'
            or config['docker_registry_image_name'] != IMAGE
            or not config['settings']['is_consistent_container_name_enabled']
            or config['settings']['is_auto_deploy_enabled']):
        raise RuntimeError('Unexpected Coolify target or unsafe container replacement')

    api(path, 'PATCH', {'docker_registry_image_tag': sha})
    # Never retry an ambiguous POST: another rollout would interrupt Telegram polling.
    deployment = api('deploy', 'POST', {'uuid': app})['deployments'][0]['deployment_uuid']
    print('Coolify deployment:', deployment, flush=True)
    for _ in range(120):
        status = api('deployments/' + deployment)['status']
        if status == 'finished':
            break
        if status in ('failed', 'cancelled', 'cancelled-by-user'):
            raise RuntimeError('Coolify deployment ' + status)
        time.sleep(5)
    else:
        raise RuntimeError('Timed out waiting for Coolify deployment')

    # Coolify may still be reporting the previous container's health at cutover.
    time.sleep(30)
    for _ in range(36):
        config = api(path)
        if config['docker_registry_image_tag'] != sha or config['docker_registry_image_name'] != IMAGE:
            raise RuntimeError('Coolify image changed during deployment')
        if config['status'] == 'running:healthy':
            print('Coolify reports healthy:', sha)
            return
        time.sleep(5)
    raise RuntimeError('Timed out waiting for application health')


if __name__ == '__main__':
    main()
