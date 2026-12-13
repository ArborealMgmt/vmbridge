# Arboreal VMBridge fork

This fork supplies the base-snapshot setup hook used by Arboreal staff bridges.
Its installer, update command, dashboard release check, and Worker update
instructions point to `ArborealMgmt/vmbridge` releases. Staff services should
install only a reviewed release from this repository.

The shared, credential-free tool recipe lives in `ArborealMgmt/arboreal-ops`
under `scripts/agent-sandbox-image/`. Set `VMBRIDGE_BASE_SETUP_SCRIPT` to an
administrator-owned copy of that recipe in each VMBridge service. A script
change needs a service restart and a new base snapshot build. Existing VMs
continue to use their current disk and can be updated with the separate runtime
provisioner.

Instabox uses its default Vault delivery unless the bridge service sets
`VMBRIDGE_INSTABOX_VAULT=off`. That setting opts out when creating and resuming
machines. The pinned SDK patch supplies the option until the SDK exposes it.

## Keeping up with upstream

Track `vkpdeveloper/vmbridge` in a separate Git remote. Review upstream tags,
merge or cherry-pick a selected release into a branch, run `bun run check` and
`bun run test:workers`, then open an Arboreal fork PR. Confirm the base hook and
release repository settings survive the update. After merge, the fork's release
workflow builds and publishes the next version. Update staff services from that
fork release, then check that new sandboxes use the intended base stamp.

Do not merge upstream's release-source defaults over the fork's values: doing
so would make `vmbridge update` fetch upstream binaries and lose this hook.
