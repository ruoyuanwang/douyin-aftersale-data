#!/usr/bin/env python3
"""Build a clean, relocatable skill folder and ZIP from an explicit allowlist."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import zipfile

FILES = ['SKILL.md','README.md','VERSION','agents/openai.yaml',
    'references/onboarding.md','references/execution.md','references/data-contract.md',
    'scripts/collector.js','scripts/page_transport.mjs','scripts/session_fetch.mjs',
    'scripts/init_run.mjs','scripts/workflow.mjs','scripts/run_fixed_scope.mjs',
    'scripts/audit_fixed_scope.mjs','scripts/export_fixed_scope.mjs','scripts/export_xlsx.py',
    'scripts/doctor.py','scripts/package_skill.py',
    'scripts/test_collector.cjs','scripts/test_workflow.mjs','scripts/test_export_xlsx.py']


def package(destination):
    source=Path(__file__).resolve().parent.parent
    destination=Path(destination).resolve()
    if destination==source or source in destination.parents:
        raise ValueError('发行目录必须在 skill 源码之外')
    folder=destination/source.name
    if folder.exists():
        raise FileExistsError('发行目录已经存在，请使用新的目录，避免覆盖：'+str(folder))
    # Preflight before making the distribution tree. Never copy broad folders.
    for name in FILES:
        file=source/name
        if file.is_symlink() or not file.is_file():raise ValueError('缺少普通文件：'+name)
        text=file.read_text(encoding='utf-8')
        if any(prefix in text for prefix in ['/'+'Users/','/'+'home/','\\'+'Users'+'\\']):
            raise ValueError('包含作者本机绝对路径：'+name)
    folder.mkdir(parents=True)
    hashes={}
    for name in FILES:
        target=folder/name
        target.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(source/name,target)
        hashes[name]=hashlib.sha256(target.read_bytes()).hexdigest()
    manifest={'name':source.name,'version':(source/'VERSION').read_text().strip(),'files_sha256':hashes,
              'contains_business_data':False,'contains_credentials':False}
    (folder/'MANIFEST.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    archive=destination/(source.name+'.zip')
    with zipfile.ZipFile(archive,'x',compression=zipfile.ZIP_DEFLATED) as z:
        for name in FILES+['MANIFEST.json']:z.write(folder/name,source.name+'/'+name)
    return {'folder':str(folder),'zip':str(archive),'files':len(FILES)+1,
            'zip_sha256':hashlib.sha256(archive.read_bytes()).hexdigest()}


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('destination',help='新的发行目录（源码目录外）')
    print(json.dumps(package(parser.parse_args().destination),ensure_ascii=False,indent=2))
