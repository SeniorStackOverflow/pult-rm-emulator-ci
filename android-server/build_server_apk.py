#!/usr/bin/env python3
"""
Build a completely self-contained Android ARM64 APK (`PultServer-arm64.apk`)
that runs the full Pult Next.js web panel + persistent PGlite WASM database
on non-rooted Android 8-15 with ZERO external dependencies (no Termux, no root).

Uses local JDK (javac/java) + sdk/patcher/tools/{r8.jar,apktool.jar,uber-apk-signer.jar}.
"""

import argparse
import gzip
import hashlib
import io
import lzma
import os
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(HERE)
TOOLS_DIR = os.path.join(REPO_ROOT, "sdk", "patcher", "tools")
R8_JAR = os.path.join(TOOLS_DIR, "r8.jar")
APKTOOL_JAR = os.path.join(TOOLS_DIR, "apktool.jar")
SIGNER_JAR = os.path.join(TOOLS_DIR, "uber-apk-signer.jar")
DEBUG_KEYSTORE = os.path.join(TOOLS_DIR, "debug.keystore")

RUNTIME_CACHE = os.path.join(HERE, "runtime-cache")
BUILD_DIR = os.path.join(HERE, "build")
DIST_DIR = os.path.join(HERE, "dist")
OUT_APK = os.path.join(DIST_DIR, "PultServer-arm64.apk")

TERMUX_BASE = "https://packages-cf.termux.dev/apt/termux-main/"
TERMUX_PACKAGES = [
    "nodejs-lts",
    "openssl",
    "libicu",
    "c-ares",
    "libsqlite",
    "zlib",
    "libc++",
    "ca-certificates",
    "cloudflared",
]

# In-place SONAME / DT_NEEDED renames (replacement MUST be <= original byte length)
SONAME_RENAMES = {
    "libz.so.1": "libz1.so",
    "libcrypto.so.4": "libcrypto4.so",
    "libssl.so.4": "libssl4.so",
    "libicudata.so.79": "libicudata79.so",
    "libicuuc.so.79": "libicuuc79.so",
    "libicui18n.so.79": "libicui18n79.so",
}

# Match exact extracted files inside Termux .debs -> target filename in lib/arm64-v8a/
LIB_FILE_RULES = [
    ("nodejs-lts", r"/bin/node$", "libpultnode.so"),
    ("zlib", r"/lib/libz\.so(\.\d+)*$", "libz1.so"),
    ("c-ares", r"/lib/libcares\.so(\.\d+)*$", "libcares.so"),
    ("libsqlite", r"/lib/libsqlite3\.so(\.\d+)*$", "libsqlite3.so"),
    ("openssl", r"/lib/libcrypto\.so\.4$", "libcrypto4.so"),
    ("openssl", r"/lib/libssl\.so\.4$", "libssl4.so"),
    ("libicu", r"/lib/libicudata\.so\.79\.\d+$", "libicudata79.so"),
    ("libicu", r"/lib/libicuuc\.so\.79\.\d+$", "libicuuc79.so"),
    ("libicu", r"/lib/libicui18n\.so\.79\.\d+$", "libicui18n79.so"),
    ("libc++", r"/lib/libc\+\+_shared\.so$", "libc++_shared.so"),
    ("cloudflared", r"/bin/cloudflared$", "libpulttunnel.so"),
]

ANDROID_SYS_LIBS = {"libc.so", "libm.so", "libdl.so", "liblog.so", "libandroid.so"}


def find_jdk_tool(name):
    exe = f"{name}.exe" if os.name == "nt" else name
    found = shutil.which(name)
    if found:
        return found
    java_home = os.environ.get("JAVA_HOME", "")
    if java_home:
        candidate = os.path.join(java_home, "bin", exe)
        if os.path.isfile(candidate):
            return candidate
    if os.name == "nt":
        for root in (
            os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs"),
            r"C:\Program Files\Eclipse Adoptium",
            r"C:\Program Files\Java",
        ):
            if not root or not os.path.isdir(root):
                continue
            for entry in os.listdir(root):
                candidate = os.path.join(root, entry, "bin", exe)
                if os.path.isfile(candidate):
                    return candidate
    raise RuntimeError(f"JDK tool '{name}' not found. Set JAVA_HOME or add JDK bin to PATH.")


def fetch_bytes(url):
    req = urllib.request.Request(url, headers={"User-Agent": "curl/8.5.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.read()


def ensure_termux_debs():
    os.makedirs(RUNTIME_CACHE, exist_ok=True)
    need_index = False
    for pkg in TERMUX_PACKAGES:
        pattern = os.path.join(RUNTIME_CACHE, f"{pkg}_*.deb")
        matches = [f for f in os.listdir(RUNTIME_CACHE) if re.match(rf"^{re.escape(pkg)}_.*\.deb$", f)]
        if not matches:
            need_index = True
            break
    pkg_index = {}
    if need_index:
        print("* downloading Termux aarch64 package index...", flush=True)
        raw = gzip.decompress(
            fetch_bytes(TERMUX_BASE + "dists/stable/main/binary-aarch64/Packages.gz")
        ).decode("utf-8")
        for blk in raw.split("\n\n"):
            m = re.search(r"(?m)^Package:\s*(\S+)", blk)
            if not m:
                continue
            f = re.search(r"(?m)^Filename:\s*(\S+)", blk)
            if f:
                pkg_index[m.group(1)] = f.group(1)

    result = {}
    for pkg in TERMUX_PACKAGES:
        matches = sorted(f for f in os.listdir(RUNTIME_CACHE) if re.match(rf"^{re.escape(pkg)}_.*\.deb$", f))
        if matches:
            result[pkg] = os.path.join(RUNTIME_CACHE, matches[-1])
            continue
        rel = pkg_index.get(pkg)
        if not rel:
            raise RuntimeError(f"Termux package not found in index: {pkg}")
        local_name = os.path.basename(rel).replace(":", "_")
        out_path = os.path.join(RUNTIME_CACHE, local_name)
        print(f"* downloading {pkg} ({local_name})...", flush=True)
        data = fetch_bytes(TERMUX_BASE + rel)
        with open(out_path, "wb") as fp:
            fp.write(data)
        result[pkg] = out_path
    return result


def iter_deb_tar(deb_path):
    with open(deb_path, "rb") as fp:
        magic = fp.read(8)
        if magic != b"!<arch>\n":
            raise RuntimeError(f"Invalid .deb archive: {deb_path}")
        while True:
            hdr = fp.read(60)
            if len(hdr) < 60:
                break
            fname = hdr[:16].decode("ascii", errors="ignore").strip()
            size = int(hdr[48:58].decode("ascii").strip())
            content = fp.read(size)
            if size % 2 == 1:
                fp.read(1)
            if fname.startswith("data.tar"):
                if fname.endswith(".xz"):
                    raw = lzma.decompress(content)
                elif fname.endswith(".gz"):
                    raw = gzip.decompress(content)
                else:
                    raw = content
                with tarfile.open(fileobj=io.BytesIO(raw), mode="r:*") as tf:
                    for m in tf.getmembers():
                        if m.isfile():
                            fobj = tf.extractfile(m)
                            if fobj is not None:
                                yield m.name, fobj.read()
                return
    raise RuntimeError(f"data.tar not found in {deb_path}")


def parse_elf64_dyn(data):
    if len(data) < 64 or not data.startswith(b"\x7fELF") or data[4] != 2 or data[5] != 1:
        return None
    e_shoff = struct.unpack_from("<Q", data, 40)[0]
    e_shentsize, e_shnum, _ = struct.unpack_from("<HHH", data, 58)
    secs = []
    for i in range(e_shnum):
        off = e_shoff + i * e_shentsize
        _, sh_type, _, _, sh_offset, sh_size, sh_link = struct.unpack_from("<IIQQQQI", data, off)
        secs.append((sh_type, sh_offset, sh_size, sh_link))
    needed = []
    sonames = []
    dynstr_ranges = set()
    for sh_type, sh_offset, sh_size, sh_link in secs:
        if sh_type == 6:  # SHT_DYNAMIC
            str_off, str_size = secs[sh_link][1], secs[sh_link][2]
            dynstr_ranges.add((str_off, str_off + str_size))
            for p in range(0, sh_size, 16):
                tag, val = struct.unpack_from("<qQ", data, sh_offset + p)
                if tag == 0:
                    break
                if tag in (1, 14):  # DT_NEEDED, DT_SONAME
                    s_pos = str_off + val
                    end = data.index(b"\x00", s_pos)
                    s_val = data[s_pos:end].decode("utf-8")
                    if tag == 1:
                        needed.append((s_pos, end, s_val))
                    else:
                        sonames.append((s_pos, end, s_val))
    return needed, sonames


def patch_elf_sonames(raw_bytes, filename):
    buf = bytearray(raw_bytes)
    parsed = parse_elf64_dyn(buf)
    if parsed is None:
        raise RuntimeError(f"Not a valid ELF64 little-endian binary: {filename}")
    needed, sonames = parsed
    patched_count = 0
    seen_offsets = set()
    for s_pos, end, s_val in needed + sonames:
        if s_pos in seen_offsets:
            continue
        new_name = SONAME_RENAMES.get(s_val)
        if not new_name:
            continue
        old_b = s_val.encode("utf-8")
        new_b = new_name.encode("utf-8")
        if len(new_b) > len(old_b):
            raise RuntimeError(f"Replacement longer than original for {s_val} -> {new_name}")
        buf[s_pos:end] = new_b + b"\x00" * (len(old_b) - len(new_b))
        seen_offsets.add(s_pos)
        patched_count += 1
    return bytes(buf), patched_count


def extract_and_patch_runtime(deb_map, libs_dir, cert_out):
    os.makedirs(libs_dir, exist_ok=True)
    os.makedirs(os.path.dirname(cert_out), exist_ok=True)

    by_pkg = {}
    for pkg, pattern, out_name in LIB_FILE_RULES:
        by_pkg.setdefault(pkg, []).append((re.compile(pattern), out_name))

    found_libs = set()
    found_cert = False

    for pkg in set(list(by_pkg.keys()) + ["ca-certificates"]):
        deb_path = deb_map[pkg]
        for member_name, data in iter_deb_tar(deb_path):
            norm = member_name.replace("\\", "/")
            if pkg == "ca-certificates" and re.search(r"/etc/tls/cert\.pem$", norm):
                with open(cert_out, "wb") as fp:
                    fp.write(data)
                found_cert = True
                continue
            for rx, out_name in by_pkg.get(pkg, []):
                if out_name in found_libs:
                    continue
                if rx.search(norm):
                    patched, count = patch_elf_sonames(data, out_name)
                    out_path = os.path.join(libs_dir, out_name)
                    with open(out_path, "wb") as fp:
                        fp.write(patched)
                    found_libs.add(out_name)
                    print(f"  + lib/arm64-v8a/{out_name} ({len(patched)//1024} KB, patched={count})", flush=True)

    expected = {rule[2] for rule in LIB_FILE_RULES}
    missing = sorted(expected - found_libs)
    if missing:
        raise RuntimeError(f"Missing runtime libraries from Termux debs: {missing}")
    if not found_cert:
        print("! warning: cert.pem not found in ca-certificates deb", flush=True)

    # Verify every DT_NEEDED across all bundled ELFs resolves!
    allowed = ANDROID_SYS_LIBS | expected
    for name in sorted(expected):
        with open(os.path.join(libs_dir, name), "rb") as fp:
            parsed = parse_elf64_dyn(fp.read())
        if parsed is None:
            raise RuntimeError(f"ELF verification failed for {name}")
        needed, _ = parsed
        unresolved = [val for _, _, val in needed if val not in allowed]
        if unresolved:
            raise RuntimeError(f"Unresolved DT_NEEDED in {name}: {unresolved}")
    print(f"* verified all {len(expected)} ELF binaries (0 unresolved DT_NEEDED)", flush=True)


def run_next_standalone_build():
    print("* building Next.js standalone bundle (PULT_STANDALONE=1)...", flush=True)
    env = os.environ.copy()
    env["PULT_STANDALONE"] = "1"
    npm_bin = "npm.cmd" if os.name == "nt" else "npm"
    subprocess.run([npm_bin, "run", "build"], cwd=REPO_ROOT, env=env, check=True)


def find_standalone_root():
    base = os.path.join(REPO_ROOT, ".next", "standalone")
    if os.path.isfile(os.path.join(base, "server.js")):
        return base
    for root, dirs, files in os.walk(base):
        dirs[:] = [d for d in dirs if d != "node_modules"]
        if "server.js" in files:
            return root
    raise RuntimeError(f"Could not locate server.js inside {base}")


def copy_tree_filtered(src, dst, skip_dir_fn=None):
    if not os.path.isdir(src):
        return
    os.makedirs(dst, exist_ok=True)
    for root, dirs, files in os.walk(src):
        rel = os.path.relpath(root, src)
        if skip_dir_fn:
            dirs[:] = [d for d in dirs if not skip_dir_fn(os.path.join(rel, d) if rel != "." else d, d)]
        target_dir = dst if rel == "." else os.path.join(dst, rel)
        os.makedirs(target_dir, exist_ok=True)
        for fname in files:
            shutil.copy2(os.path.join(root, fname), os.path.join(target_dir, fname))


def build_server_zip(cert_path, out_zip, out_version):
    sa_root = find_standalone_root()
    print(f"* staging standalone server from {sa_root}", flush=True)
    stage = os.path.join(BUILD_DIR, "server-stage")
    if os.path.isdir(stage):
        shutil.rmtree(stage)
    os.makedirs(stage, exist_ok=True)

    # Copy Next.js standalone output (skip desktop native @next/swc-* binaries)
    def skip_dir(rel_path, dirname):
        norm = rel_path.replace("\\", "/")
        if norm.startswith("node_modules/@next/swc-"):
            return True
        if dirname == ".pglite":
            return True
        return False

    copy_tree_filtered(sa_root, stage, skip_dir_fn=skip_dir)

    # Ensure .next/static is included (Next.js standalone expects it manually copied)
    static_src = os.path.join(REPO_ROOT, ".next", "static")
    static_dst = os.path.join(stage, ".next", "static")
    copy_tree_filtered(static_src, static_dst)

    # Ensure PGlite WASM assets are present
    pglite_dist_src = os.path.join(REPO_ROOT, "node_modules", "@electric-sql", "pglite", "dist")
    pglite_dist_dst = os.path.join(stage, "node_modules", "@electric-sql", "pglite", "dist")
    if not os.path.isdir(pglite_dist_src):
        raise RuntimeError(f"Missing PGlite dist at {pglite_dist_src}")
    copy_tree_filtered(pglite_dist_src, pglite_dist_dst)
    for asset_name in ("pglite.wasm", "pglite.data"):
        p = os.path.join(pglite_dist_dst, asset_name)
        if not os.path.isfile(p):
            raise RuntimeError(f"Required PGlite asset missing: {p}")

    # Copy runtime-read repo directories
    copy_tree_filtered(os.path.join(REPO_ROOT, "migrations"), os.path.join(stage, "migrations"))
    copy_tree_filtered(os.path.join(REPO_ROOT, "companion"), os.path.join(stage, "companion"))
    copy_tree_filtered(os.path.join(REPO_ROOT, "sdk", "android"), os.path.join(stage, "sdk", "android"))
    panel_dst = os.path.join(stage, "src", "panel")
    os.makedirs(panel_dst, exist_ok=True)
    shutil.copy2(os.path.join(REPO_ROOT, "src", "panel", "app.html"), os.path.join(panel_dst, "app.html"))

    # Copy CA cert bundle
    if os.path.isfile(cert_path):
        certs_dst = os.path.join(stage, "certs")
        os.makedirs(certs_dst, exist_ok=True)
        shutil.copy2(cert_path, os.path.join(certs_dst, "cert.pem"))

    # Pack into deterministic zip + sha256 version tag
    print("* packing pult-server.zip...", flush=True)
    h = hashlib.sha256()
    file_count = 0
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for root, dirs, files in os.walk(stage):
            dirs.sort()
            files.sort()
            for fname in files:
                full = os.path.join(root, fname)
                rel = os.path.relpath(full, stage).replace(os.sep, "/")
                with open(full, "rb") as fp:
                    data = fp.read()
                h.update(rel.encode("utf-8") + b"\0")
                h.update(data)
                zf.writestr(rel, data)
                file_count += 1
    version = h.hexdigest()[:16]
    with open(out_version, "w", encoding="utf-8") as fp:
        fp.write(version)
    print(f"* pult-server.zip ready: {file_count} files, {os.path.getsize(out_zip)/(1024*1024):.1f} MB, version={version}", flush=True)


def compile_java_to_dex(out_dex):
    javac = find_jdk_tool("javac")
    java = find_jdk_tool("java")
    stubs_dir = os.path.join(HERE, "stubs")
    src_dir = os.path.join(HERE, "src")
    stubs_cls = os.path.join(BUILD_DIR, "stubs-classes")
    app_cls = os.path.join(BUILD_DIR, "app-classes")
    for d in (stubs_cls, app_cls):
        if os.path.isdir(d):
            shutil.rmtree(d)
        os.makedirs(d, exist_ok=True)

    def collect_java(base):
        out = []
        for root, _, files in os.walk(base):
            for f in files:
                if f.endswith(".java"):
                    out.append(os.path.join(root, f))
        return sorted(out)

    stub_files = collect_java(stubs_dir)
    app_files = collect_java(src_dir)

    print(f"* compiling {len(stub_files)} Android stubs...", flush=True)
    subprocess.run([javac, "--release", "8", "-encoding", "UTF-8", "-d", stubs_cls] + stub_files, check=True)

    stubs_jar = os.path.join(BUILD_DIR, "android-stubs.jar")
    with zipfile.ZipFile(stubs_jar, "w", compression=zipfile.ZIP_STORED) as zf:
        for root, _, files in os.walk(stubs_cls):
            for f in files:
                full = os.path.join(root, f)
                zf.write(full, os.path.relpath(full, stubs_cls).replace(os.sep, "/"))

    print(f"* compiling {len(app_files)} app Java files...", flush=True)
    subprocess.run(
        [javac, "--release", "8", "-encoding", "UTF-8", "-cp", stubs_jar, "-d", app_cls] + app_files,
        check=True,
    )

    class_files = []
    for root, _, files in os.walk(app_cls):
        for f in files:
            if f.endswith(".class"):
                class_files.append(os.path.join(root, f))
    if not class_files:
        raise RuntimeError("No compiled app .class files produced")

    dex_out_dir = os.path.join(BUILD_DIR, "dex")
    if os.path.isdir(dex_out_dir):
        shutil.rmtree(dex_out_dir)
    os.makedirs(dex_out_dir, exist_ok=True)

    print(f"* converting {len(class_files)} classes to classes.dex (D8 min-api 26)...", flush=True)
    subprocess.run(
        [
            java,
            "-Xmx1024m",
            "-cp",
            R8_JAR,
            "com.android.tools.r8.D8",
            "--min-api",
            "26",
            "--lib",
            stubs_jar,
            "--output",
            dex_out_dir,
        ]
        + class_files,
        check=True,
    )
    produced = os.path.join(dex_out_dir, "classes.dex")
    if not os.path.isfile(produced):
        raise RuntimeError("D8 did not produce classes.dex")
    shutil.copy2(produced, out_dex)


def build_base_resource_apk(out_base_apk):
    java = find_jdk_tool("java")
    res_stage = os.path.join(BUILD_DIR, "apk-res")
    if os.path.isdir(res_stage):
        shutil.rmtree(res_stage)
    os.makedirs(res_stage, exist_ok=True)
    shutil.copy2(os.path.join(HERE, "apktool.yml"), os.path.join(res_stage, "apktool.yml"))
    shutil.copy2(os.path.join(HERE, "AndroidManifest.xml"), os.path.join(res_stage, "AndroidManifest.xml"))
    copy_tree_filtered(os.path.join(HERE, "res"), os.path.join(res_stage, "res"))

    print("* building resource APK (apktool b)...", flush=True)
    subprocess.run(
        [java, "-Xmx1024m", "-jar", APKTOOL_JAR, "b", res_stage, "-o", out_base_apk, "-f"],
        check=True,
    )


def merge_and_sign_apk(base_apk, dex_path, libs_dir, server_zip, version_file):
    java = find_jdk_tool("java")
    unsigned_apk = os.path.join(BUILD_DIR, "unsigned.apk")
    sign_dir = os.path.join(BUILD_DIR, "signed")
    if os.path.isdir(sign_dir):
        shutil.rmtree(sign_dir)
    os.makedirs(sign_dir, exist_ok=True)

    print("* assembling unsigned APK (native libs STORED uncompressed)...", flush=True)
    with zipfile.ZipFile(unsigned_apk, "w") as out_zf:
        with zipfile.ZipFile(base_apk, "r") as in_zf:
            for item in in_zf.infolist():
                if item.filename.startswith("META-INF/"):
                    continue
                data = in_zf.read(item.filename)
                zi = zipfile.ZipInfo(item.filename)
                zi.compress_type = item.compress_type
                out_zf.writestr(zi, data)

        out_zf.write(dex_path, "classes.dex", compress_type=zipfile.ZIP_DEFLATED)
        out_zf.write(server_zip, "assets/pult-server.zip", compress_type=zipfile.ZIP_STORED)
        out_zf.write(version_file, "assets/pult-server.version", compress_type=zipfile.ZIP_STORED)

        for fname in sorted(os.listdir(libs_dir)):
            if not fname.endswith(".so"):
                continue
            full = os.path.join(libs_dir, fname)
            out_zf.write(full, f"lib/arm64-v8a/{fname}", compress_type=zipfile.ZIP_STORED)

    print("* zipalign + sign (uber-apk-signer)...", flush=True)
    if not os.path.isfile(DEBUG_KEYSTORE):
        # Generate using patcher.py ensure_keystore logic if missing
        keytool = find_jdk_tool("keytool")
        subprocess.run(
            [
                keytool,
                "-genkeypair",
                "-v",
                "-keystore",
                DEBUG_KEYSTORE,
                "-storepass",
                "android",
                "-alias",
                "androiddebugkey",
                "-keypass",
                "android",
                "-keyalg",
                "RSA",
                "-keysize",
                "2048",
                "-validity",
                "10000",
                "-dname",
                "CN=Android Debug,O=Android,C=US",
            ],
            check=True,
        )

    subprocess.run(
        [
            java,
            "-Xmx1024m",
            "-jar",
            SIGNER_JAR,
            "-a",
            unsigned_apk,
            "--ks",
            DEBUG_KEYSTORE,
            "--ksAlias",
            "androiddebugkey",
            "--ksPass",
            "android",
            "--ksKeyPass",
            "android",
            "--allowResign",
            "-o",
            sign_dir,
        ],
        check=True,
    )

    os.makedirs(DIST_DIR, exist_ok=True)
    signed = [f for f in os.listdir(sign_dir) if f.endswith("-aligned-signed.apk")]
    if not signed:
        raise RuntimeError("uber-apk-signer did not output *-aligned-signed.apk")
    shutil.copy2(os.path.join(sign_dir, signed[0]), OUT_APK)
    print(f"* DONE: {OUT_APK} ({os.path.getsize(OUT_APK)/(1024*1024):.1f} MB)", flush=True)


def main():
    parser = argparse.ArgumentParser(description="Build standalone PultServer-arm64.apk")
    parser.add_argument("--skip-next-build", action="store_true", help="reuse existing .next/standalone")
    args = parser.parse_args()

    for jar in (R8_JAR, APKTOOL_JAR, SIGNER_JAR):
        if not os.path.isfile(jar):
            raise RuntimeError(f"Missing tool jar: {jar} (run `python sdk/patcher/patcher.py tools` first)")

    os.makedirs(BUILD_DIR, exist_ok=True)
    libs_dir = os.path.join(BUILD_DIR, "libs-arm64")
    if os.path.isdir(libs_dir):
        shutil.rmtree(libs_dir)
    cert_path = os.path.join(BUILD_DIR, "cert.pem")
    server_zip = os.path.join(BUILD_DIR, "pult-server.zip")
    version_file = os.path.join(BUILD_DIR, "pult-server.version")
    dex_path = os.path.join(BUILD_DIR, "classes.dex")
    base_apk = os.path.join(BUILD_DIR, "base.apk")

    deb_map = ensure_termux_debs()
    extract_and_patch_runtime(deb_map, libs_dir, cert_path)

    if not args.skip_next_build:
        run_next_standalone_build()
    build_server_zip(cert_path, server_zip, version_file)
    compile_java_to_dex(dex_path)
    build_base_resource_apk(base_apk)
    merge_and_sign_apk(base_apk, dex_path, libs_dir, server_zip, version_file)


if __name__ == "__main__":
    main()
