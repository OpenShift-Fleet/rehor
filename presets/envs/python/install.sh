#!/bin/bash
# Python env preset — pyenv with a prebuilt default, plus pinned ruff/mypy.
set -e

. "$(dirname "${BASH_SOURCE[0]}")/../../lib/hermetic.sh"

export PYENV_ROOT="${PYENV_ROOT:-/usr/local/pyenv}"
PYTHONVERSIONS="${PYTHONVERSIONS:-3.12.8}"
DEFAULT=$(echo $PYTHONVERSIONS | awk '{print $1}')
REQUIREMENTS="${PYTHON_TOOLS_REQUIREMENTS:-/tmp/requirements-python-tools.txt}"

if [ -d "$PYENV_ROOT" ] && [ -f /etc/profile.d/pyenv.sh ] \
    && command -v ruff &>/dev/null && command -v mypy &>/dev/null; then
    echo "python preset: already installed, skipping"
    exit 0
fi

if [ ! -f "$REQUIREMENTS" ]; then
    echo "ERROR: pinned Python tool requirements not found at $REQUIREMENTS" >&2
    exit 1
fi

if is_hermetic; then
    # The image build has no network. Hermeto prefetches pyenv, CPython source,
    # and the Python tools; python-build consumes its source cache offline.
    . /cachi2/cachi2.env
    mkdir -p "$PYENV_ROOT/cache"
    tar -xzf "$(hermetic_artifact pyenv-2.9.1.tar.gz)" -C "$PYENV_ROOT" --strip-components=1
    for version in $PYTHONVERSIONS; do
        cp "$(hermetic_artifact "Python-${version}.tar.xz")" "$PYENV_ROOT/cache/Python-${version}.tar.xz"
    done
else
    if [ ! -d "$PYENV_ROOT" ]; then
        git clone --depth 1 --branch v2.9.1 https://github.com/pyenv/pyenv.git "$PYENV_ROOT"
    fi
fi

mkdir -p "$PYENV_ROOT/cache"
# readline-devel is not available from UBI9 AppStream; Python works for bot/CI
# use without readline support. Hermetic builds resolve these RPMs from the
# local repositories generated from rpms.lock.yaml.
dnf --disableplugin=subscription-manager --disablerepo='*' --enablerepo='ubi-*' install -y --nodocs \
    patch zlib-devel bzip2-devel openssl-devel libffi-devel sqlite-devel ncurses-devel xz-devel xz
dnf clean all

export PATH="$PYENV_ROOT/bin:$PATH"
export PYTHON_BUILD_CACHE_PATH="$PYENV_ROOT/cache"
eval "$(pyenv init -)"

for version in $PYTHONVERSIONS; do
    if pyenv versions --bare 2>/dev/null | grep -q "^${version}$"; then
        echo "Python ${version} already installed, skipping"
        continue
    fi
    echo "Installing Python ${version}..."
    PYTHON_CONFIGURE_OPTS="${PYTHON_CONFIGURE_OPTS:---without-ensurepip}" pyenv install "${version}"
done

pyenv global "${DEFAULT}"

cat > /etc/profile.d/pyenv.sh <<'PROFILE'
export PYENV_ROOT="/usr/local/pyenv"
export PATH="$PYENV_ROOT/bin:$PATH"
eval "$(pyenv init -)"
PROFILE

PYENV_PYTHON="$(pyenv prefix)/bin/python"
if ! "$PYENV_PYTHON" -m pip --version &>/dev/null; then
    if is_hermetic; then
        # get-pip embeds bootstrap pip; Cachi2 exposes the pinned pip wheel from
        # the local file index. Install the remaining tools with hash checking.
        "$PYENV_PYTHON" "$(hermetic_artifact get-pip.py)" \
            --no-index --no-deps pip==26.3.1
    else
        "$PYENV_PYTHON" -c "import urllib.request; urllib.request.urlretrieve('https://bootstrap.pypa.io/get-pip.py', '/tmp/get-pip.py')"
        "$PYENV_PYTHON" /tmp/get-pip.py
        rm -f /tmp/get-pip.py
    fi
fi

"$PYENV_PYTHON" -m pip install --require-hashes --no-deps -r "$REQUIREMENTS"

ln -sf "$PYENV_ROOT/bin/pyenv" /usr/local/bin/pyenv
ln -sf "$(pyenv prefix)/bin/ruff" /usr/local/bin/ruff
ln -sf "$(pyenv prefix)/bin/mypy" /usr/local/bin/mypy
