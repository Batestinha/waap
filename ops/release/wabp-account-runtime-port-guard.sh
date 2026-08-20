#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

readonly installed_root=/usr/local/libexec/topomare-wabp
readonly installed_nft=${installed_root}/wabp-account-runtime-port-guard.nft
readonly installed_validator=${installed_root}/validate-wabp-account-runtime-port-guard.py
readonly installed_script=${installed_root}/wabp-account-runtime-port-guard.sh
readonly installed_manifest=/etc/topomare/wabp-account-runtime-port-guard.sha256
readonly installed_unit=/etc/systemd/system/topomare-wabp-account-runtime-port-guard.service
readonly installed_dropin=/etc/systemd/system/docker.service.d/40-topomare-wabp-account-runtime-port-guard.conf
readonly table_family=inet
readonly table_name=topomare_wabp_port_guard

die() {
	printf 'WABP account-runtime port guard: %s\n' "$*" >&2
	exit 1
}

require_root() {
	[[ ${EUID} -eq 0 ]] || die 'must run as root'
}

assert_regular_file() {
	local path=$1 mode=$2
	[[ -f ${path} && ! -L ${path} ]] || die "not an exact regular file: ${path}"
	[[ $(stat -Lc '%u:%g:%a:%h' -- "${path}") == "0:0:${mode}:1" ]] ||
		die "unexpected owner, mode, or link count: ${path}"
}

validate_installed_files() {
	assert_regular_file "${installed_nft}" 600
	assert_regular_file "${installed_validator}" 755
	assert_regular_file "${installed_script}" 755
	assert_regular_file "${installed_manifest}" 600
	assert_regular_file "${installed_unit}" 644
	assert_regular_file "${installed_dropin}" 644
	/usr/bin/sha256sum --check --strict "${installed_manifest}" >/dev/null ||
		die 'installed release artifacts differ from the reviewed manifest'
}

validate_live_policy() {
	validate_installed_files
	/usr/sbin/nft -c -f "${installed_nft}"
	/usr/sbin/nft -j list table "${table_family}" "${table_name}" |
		/usr/bin/python3 "${installed_validator}"
}

contains_unit() {
	local property=$1 unit=$2 value
	value=$(/usr/bin/systemctl show docker.service --property="${property}" --value)
	[[ " ${value} " == *" ${unit} "* ]]
}

validate_persistence() {
	[[ $(/usr/bin/systemctl is-enabled topomare-wabp-account-runtime-port-guard.service) == enabled ]] ||
		die 'guard unit is not enabled'
	[[ $(/usr/bin/systemctl is-active topomare-wabp-account-runtime-port-guard.service) == active ]] ||
		die 'guard unit is not active'
	[[ $(/usr/bin/systemctl show topomare-wabp-account-runtime-port-guard.service \
		--property=FragmentPath --value) == "${installed_unit}" ]] ||
		die 'guard unit fragment path differs'
	local guard_exec
	guard_exec=$(/usr/bin/systemctl show topomare-wabp-account-runtime-port-guard.service \
		--property=ExecStart --value)
	[[ ${guard_exec} == *"path=${installed_script}"* && \
		${guard_exec} == *"argv[]=${installed_script} apply"* ]] ||
		die 'guard unit ExecStart differs'
	local docker_dropins
	docker_dropins=$(/usr/bin/systemctl show docker.service --property=DropInPaths --value)
	[[ " ${docker_dropins} " == *" ${installed_dropin} "* ]] ||
		die 'Docker does not load the reviewed guard drop-in'
	contains_unit Requires topomare-wabp-account-runtime-port-guard.service ||
		die 'Docker does not require the guard unit'
	contains_unit After topomare-wabp-account-runtime-port-guard.service ||
		die 'Docker is not ordered after the guard unit'
	local docker_prestart
	docker_prestart=$(/usr/bin/systemctl show docker.service --property=ExecStartPre --value)
	[[ ${docker_prestart} == *"path=${installed_script}"* && \
		${docker_prestart} == *"argv[]=${installed_script} apply"* ]] ||
		die 'Docker does not reapply the guard before every daemon start'
}

apply_guard() {
	require_root
	validate_installed_files
	/usr/sbin/nft -c -f "${installed_nft}"
	/usr/sbin/nft -f "${installed_nft}"
	validate_live_policy
}

install_guard() {
	require_root
	local source_root
	source_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
	local source_unit=${source_root}/systemd/topomare-wabp-account-runtime-port-guard.service
	local source_dropin=${source_root}/systemd/docker.service.d/40-topomare-wabp-account-runtime-port-guard.conf
	local source_manifest=${source_root}/wabp-account-runtime-port-guard.sha256
	for path in \
		"${source_root}/wabp-account-runtime-port-guard.nft" \
		"${source_root}/validate-wabp-account-runtime-port-guard.py" \
		"${source_root}/wabp-account-runtime-port-guard.sh" \
		"${source_manifest}" "${source_unit}" "${source_dropin}"; do
		[[ -f ${path} && ! -L ${path} ]] || die "missing source artifact: ${path}"
	done
	/usr/sbin/nft -c -f "${source_root}/wabp-account-runtime-port-guard.nft"
	/usr/bin/install -d -o root -g root -m 0755 /etc/topomare "${installed_root}" \
		"$(dirname -- "${installed_dropin}")"
	/usr/bin/install -o root -g root -m 0600 \
		"${source_root}/wabp-account-runtime-port-guard.nft" "${installed_nft}"
	/usr/bin/install -o root -g root -m 0755 \
		"${source_root}/validate-wabp-account-runtime-port-guard.py" "${installed_validator}"
	/usr/bin/install -o root -g root -m 0755 \
		"${source_root}/wabp-account-runtime-port-guard.sh" "${installed_script}"
	/usr/bin/install -o root -g root -m 0600 "${source_manifest}" "${installed_manifest}"
	/usr/bin/install -o root -g root -m 0644 "${source_unit}" "${installed_unit}"
	/usr/bin/install -o root -g root -m 0644 "${source_dropin}" "${installed_dropin}"
	validate_installed_files
	/usr/bin/systemctl daemon-reload
	/usr/bin/systemctl enable topomare-wabp-account-runtime-port-guard.service
	if /usr/bin/systemctl is-active --quiet topomare-wabp-account-runtime-port-guard.service; then
		apply_guard
	else
		/usr/bin/systemctl start topomare-wabp-account-runtime-port-guard.service
	fi
	validate_live_policy
	validate_persistence
}

case ${1:-} in
	apply)
		[[ $# -eq 1 ]] || die 'apply takes no additional arguments'
		apply_guard
		;;
	validate)
		[[ $# -eq 1 ]] || die 'validate takes no additional arguments'
		require_root
		validate_live_policy
		validate_persistence
		;;
	install)
		[[ $# -eq 1 ]] || die 'install takes no additional arguments'
		install_guard
		;;
	*)
		die 'usage: wabp-account-runtime-port-guard.sh install|apply|validate'
		;;
esac
