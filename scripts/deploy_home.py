"""Run on the private Docker host, not on an Actions runner. Only read GitHub metadata."""
import json
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path

REPO = 'dimensi/tg-trip-watcher'
IMAGE = 'ghcr.io/' + REPO
WORKFLOW = 'actions/workflows/deploy.yml/runs?branch=main&per_page=1'
STATE = Path.home() / '.local/state/tg-trip-watcher/deploy.json'


def github(path):
    with urllib.request.urlopen(f'https://api.github.com/repos/{REPO}/{path}', timeout=20) as response:
        return json.load(response)


def release(previous):
    runs = github(WORKFLOW)['workflow_runs']
    if not runs:
        return None
    run = runs[0]
    number, attempt = int(run['run_number']), int(run['run_attempt'])
    if [number, attempt] <= previous or run['status'] != 'completed' or run['conclusion'] != 'success':
        return None
    sha = run['head_sha']
    if (run['event'] not in ('push', 'workflow_dispatch') or run['head_branch'] != 'main'
            or run['head_repository']['full_name'] != REPO or run['path'] != '.github/workflows/deploy.yml'
            or not re.fullmatch('[a-f0-9]{40}', sha)):
        return None
    artifacts = github(f"actions/runs/{int(run['id'])}/artifacts")['artifacts']
    names = [a['name'] for a in artifacts if not a['expired'] and a['name'].startswith(f'coolify-{attempt}-')]
    if len(names) != 1 or not re.fullmatch(f'coolify-{attempt}-[a-f0-9]{{64}}', names[0]):
        return None
    if github('git/ref/heads/main')['object']['sha'] != sha:
        return None
    return {'run': [number, attempt], 'sha': sha, 'digest': 'sha256:' + names[0].split('-')[-1]}


def coolify(path, method='GET', data=None):
    # Never attach the private credential to a GitHub request, proxy or redirect.
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request('http://127.0.0.1:8000/api/v1/' + path, method=method,
                                     data=json.dumps(data).encode() if data else None,
                                     headers={'Content-Type': 'application/json', 'Accept': 'application/json'})
    token = (Path(os.environ['CREDENTIALS_DIRECTORY']) / 'coolify').read_text().strip()
    request.add_unredirected_header('Authorization', 'Bearer ' + token)
    with client.open(request, timeout=30) as response:
        return json.load(response)


def docker(*args):
    return subprocess.check_output(['docker', *args], text=True, timeout=15).strip()


def current(app, target):
    container = docker('inspect', '--format', '{{.Image}}', app)
    image = json.loads(docker('image', 'inspect', '--format', '{{json .RepoDigests}}', container))
    revision = docker('inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', app)
    return revision == target['sha'] and IMAGE + '@' + target['digest'] in (image or [])


def ready(app, target):
    if not current(app, target):
        raise RuntimeError('Running image differs from the CI release')
    probe = """require('http').get({socketPath:'/tmp/tg-trip-watcher/ops.sock',path:'/ready'},
      r=>{r.resume();process.exitCode=r.statusCode===200?0:1}).on('error',()=>process.exitCode=1)"""
    for _ in range(30):
        if (docker('inspect', '--format', '{{.State.Health.Status}}', app) == 'healthy'
                and subprocess.run(['docker', 'exec', app, 'node', '-e', probe], timeout=10).returncode == 0):
            return
        time.sleep(5)
    raise RuntimeError('Bot did not become ready')


def save(state):
    STATE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE.with_suffix('.tmp')
    tmp.write_text(json.dumps(state) + '\n')
    tmp.replace(STATE)


def main():
    app = os.environ['COOLIFY_APP_UUID']
    if not re.fullmatch('[a-zA-Z0-9_-]+', app):
        raise ValueError('Invalid application UUID')
    previous = json.loads(STATE.read_text()) if STATE.exists() else {}
    target = release(previous.get('run', [0, 0]))
    if not target:
        return
    config = coolify('applications/' + app)
    if (config['uuid'] != app or config['build_pack'] != 'dockerimage'
            or config['docker_registry_image_name'] != IMAGE
            or not config['settings']['is_consistent_container_name_enabled']):
        raise RuntimeError('Unexpected Coolify target or unsafe container replacement')
    if docker('ps', '--filter', 'volume=' + app + '-data', '--format', '{{.Names}}') != app:
        raise RuntimeError('Expected exactly one running bot on the data volume')
    print('CI release:', target, flush=True)
    if not current(app, target):
        coolify('applications/' + app, 'PATCH', {'docker_registry_image_tag': target['sha']})
        # Never keep restarting a broken release or repeat an uncertain POST.
        # A new run/attempt is the explicit retry after an operator intervention.
        save({**target, 'status': 'requested'})
        deployed = coolify('deploy', 'POST', {'uuid': app})
        deployment = deployed['deployments'][0]['deployment_uuid']
        print('Coolify deployment:', deployment, flush=True)
        for _ in range(120):
            status = coolify('deployments/' + deployment)['status']
            if status == 'finished':
                break
            if status in ('failed', 'cancelled', 'cancelled-by-user'):
                raise RuntimeError('Coolify deployment ' + status)
            time.sleep(5)
        else:
            raise RuntimeError('Coolify deployment timed out')
    ready(app, target)
    save({**target, 'status': 'ready'})
    print('Ready:', target['sha'])


if __name__ == '__main__':
    main()
