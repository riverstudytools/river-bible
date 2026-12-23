"""Writes stub_c.c / stub_m.c: empty functions named after everything our object
files need that Android's libc and libm really export at the given API level.
Anything missing from Android's lists stops the build here, not on the phone."""
import re, subprocess, sys

out, libc_map, libm_map, api, arch = sys.argv[1:]
api = int(api)
arch = {'arm64': 'arm64', 'x86_64': 'x86_64'}[arch]

def exported(path):
    names = set()
    for line in open(path):
        m = re.match(r'\s+([A-Za-z_]\w*);\s*(?:#(.*))?$', line)
        if not m: continue
        tags = (m[2] or '').split()
        arches = {'arm', 'arm64', 'x86', 'x86_64', 'riscv64'} & set(tags)
        if arches and arch not in arches: continue
        if {'platform-only', 'apex', 'llndk'} & set(tags) and not any(t.startswith('introduced') for t in tags): continue
        since = [int(t.split('=')[1]) for t in tags if re.fullmatch(rf'introduced(-{arch})?=\d+', t)]
        if since and max(since) > api: continue
        names.add(m[1])
    return names

objs = [f'{out}/{n}.o' for n in ('river_db', 'river_jni', 'sqlite3', 'zstddec')]
undefined, defined = set(), set()
for line in subprocess.run(['nm', *objs], capture_output=True, text=True, check=True).stdout.splitlines():
    f = line.split()
    if len(f) == 2 and f[0] in 'Uw': undefined.add(f[1])
    elif len(f) == 3: defined.add(f[2])
need = undefined - defined - {'_GLOBAL_OFFSET_TABLE_'}
c, m = exported(libc_map), exported(libm_map)
missing = sorted(need - c - m)
if missing:
    sys.exit(f'{arch}: not available on Android API {api}: {", ".join(missing)}')
DATA = {'environ', 'stdin', 'stdout', 'stderr', '__stack_chk_guard'}
for lib, names in (('c', need & c), ('m', need & m - c)):
    with open(f'{out}/stub_{lib}.c', 'w') as f:
        for n in sorted(names):
            f.write(f'void *{n};\n' if n in DATA else f'void {n}(void) {{}}\n')
print(f'{arch}: {len(need)} system functions, all present in Android API {api}')
