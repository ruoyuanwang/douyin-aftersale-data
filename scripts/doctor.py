#!/usr/bin/env python3
"""Read-only local environment check. Does not access browser sessions or network."""
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

root=Path(__file__).resolve().parent.parent
node=shutil.which('node')
version=None
if node:
    try:
        version=subprocess.check_output([node,'--version'],text=True,timeout=10).strip()
    except (OSError,subprocess.SubprocessError):
        pass
match=re.match(r'v(\d+)',version or '')
node_ok=bool(match and int(match[1])>=20)
python_ok=sys.version_info>=(3,9)
required=['SKILL.md','references/onboarding.md','scripts/collector.js','scripts/workflow.mjs',
          'scripts/page_transport.mjs','scripts/init_run.mjs','scripts/audit_fixed_scope.mjs',
          'scripts/export_fixed_scope.mjs','scripts/export_xlsx.py']
missing=[name for name in required if not (root/name).is_file()]
result={'python':sys.version.split()[0],'python_ok':python_ok,'node_version':version,'node_ok':node_ok,
        'ego_browser_command_found':bool(shutil.which('ego-browser')),
        'missing_package_files':missing,'offline_export_ready':python_ok and not missing,
        'online_runtime_ready':node_ok and not missing,
        'login_verified':False,
        'next':'仍需受支持浏览器工具、用户正常登录、同店核验及在线样本；本检查不会访问店铺。'}
print(json.dumps(result,ensure_ascii=False,indent=2))
sys.exit(0 if node_ok and python_ok and not missing else 2)
