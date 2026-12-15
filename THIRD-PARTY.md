# Licenses and notices

Roadmapper contributions are licensed under MIT (LICENSE). Third-party
material retains its own terms.

* @brosoft/ui 0.1.0 and its own assets are licensed under MIT by authorization
  of the rights holder. See vendor/brosoft-ui/LICENSE and the LICENSE in the
  package. This repack updates the metadata, license and README only.
  The compiled files match the original package with SHA-256
  08cbd561f65a4117756c5ef9ffe088877cd2ab5674265410831570b844fb55cf.
  See vendor/brosoft-ui/SHA256SUMS for the repack digest.
* NPM-NOTICES.txt contains the lockfile dependency terms, including development
  packages. pg-types and pgpass supply their MIT terms in README.md.
  The npm CLI is a build tool and is not distributed.
* agent/NOTICES.txt includes Go runtime and vendored Go terms. Each agent
  binary prints these and the project license with --licenses.
* The installation and update payloads include the bundled Node.js distribution
  terms in docs/NODE-LICENSE.txt. Supply the matching distribution's complete
  license when building.
* The four Ansible bundles (install, update, agent and recovery) include
  unchanged wheels with their own dist-info license files. Keep those files,
  WHEEL-NOTICES.txt and RUST-COPYRIGHT.html.txt with the wheels. The latter is
  the original Rust standard library copyright document saved as plain text.
  Wheel hashes, upstream release URLs, component versions and notice hashes
  are in WHEEL-NOTICES.txt. Ubuntu packages are acquired separately.

## Ansible Core 2.21.7 (GPL-3.0-or-later)

The separate command-line tool is invoked locally. Roadmapper's MIT grant
does not cover Ansible. In the wheel see ansible_core-2.21.7.dist-info/licenses/
for COPYING (GPLv3 including warranty disclaimers) and additional upstream
licenses. Preserve copyright, license and no-warranty notices and provide
recipients with the GPL when passing on verbatim source (GPLv3 section 4).
The wheel contains Python source. All 1,101 files outside dist-info match
lib/ or test/lib/ in the [upstream source distribution](https://files.pythonhosted.org/packages/fa/20/53fea2e485ba90826c7bae400ce764a88c94fda06b756c599250e8d2e9d7/ansible_core-2.21.7.tar.gz)
including the code used by the command-line entry points. The sdist also
provides packaging inputs including pyproject.toml.

* ansible_core-2.21.7.tar.gz SHA-256
  59befcde2782d45f69a47bee3d4451aa4d919be3fc83e97a4c4a334db62c6337
* ansible_core-2.21.7-py3-none-any.whl SHA-256
  82ceaded82b8a4de1b7a76c3eb04014b99c009bb85c5f07c0288ab58fbdb719e

Keep this exact source link and digest next to the download instructions.
For object code distributed by download under GPLv3 section 6(d), offer
equivalent access to complete Corresponding Source at no further charge.
If using another server, give clear directions next to the object code
and ensure continued availability for as long as required. Check the link
and retain the matching source to provide an equivalent mirror if necessary.
Reassess sections 5 and 6 for modifications or compiled distributions.
Section 5 addresses aggregates of independent works. Bundling the separate
unmodified CLI alone does not relicense Roadmapper under the GPL.
See [GPLv3 sections 1, 4–6](https://www.gnu.org/licenses/gpl-3.0.html).

## Native components

Cryptography 51.0.1 includes two CycloneDX inventories under dist-info/sboms/.
The Rust list covers all 40 entries, including seven local crates and build
dependencies. Inclusion in that list alone does not prove runtime linkage.
OpenSSL 4.1.1 uses the separate upstream release identified in sbom.json.
Rust 1.100.1 is identified by the extension's compiler record. PyYAML 6.0.5
contains LibYAML 0.2.6 and Cython 3.3.2 generated bindings in both variants.
MarkupSafe 3.0.4 ships its own C extension and license.

Both CFFI 2.1.1 wheels (cp312 and cp314) statically link libffi. The exact
libffi patch version is unknown. The documented reference releases 3.4.5
and 3.4.6 have byte-identical original LICENSE files. WHEEL-NOTICES.txt
includes that license in full once and all relevant copyright variants
from both releases. The review identified no specific unmet license
obligation. This assessment provides no legal guarantee.
