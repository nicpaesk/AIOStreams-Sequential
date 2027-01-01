import type { UserData } from '../db/schemas.js';

type FetchConfig = Pick<UserData, 'groups' | 'dynamicAddonFetching'>;
type GroupConfig = FetchConfig & Pick<UserData, 'presets'>;

/** Match the fetcher, including older imports that omit groups.enabled. */
export function fetchingStrategy({
  groups,
  dynamicAddonFetching,
}: FetchConfig) {
  if (dynamicAddonFetching?.enabled) return 'dynamic';
  if (groups?.enabled ?? groups?.groupings?.length) return 'groups';
  return 'default';
}

/** Presets are assigned by instance ID. One preset can create several addons. */
export function unassignedPresets({ groups, presets }: GroupConfig) {
  const assigned = new Set(groups?.groupings?.flatMap((row) => row.addons));
  return presets.filter(({ instanceId }) => !assigned.has(instanceId));
}

/** Shared between the settings editor, strict saves and variant validation. */
export function groupConfigIssues(config: GroupConfig, allowInherited = false) {
  const issues: { index: number; message: string }[] = [];
  if (fetchingStrategy(config) !== 'groups') return issues;
  const rows = config.groups?.groupings ?? [];
  if (!rows.length) {
    issues.push({ index: 0, message: 'Add a group or choose Default.' });
    return issues;
  }
  const known = new Set(config.presets.map((preset) => preset.instanceId));
  const owner = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    if (
      !row.addons.length &&
      (index > 0 || (!allowInherited && !unassignedPresets(config).length))
    ) {
      issues.push({ index, message: 'Select an addon or remove this group.' });
    }
    if (index > 0 && !row.condition.trim()) {
      issues.push({
        index,
        message: 'Enter a condition that returns true or false.',
      });
    }
    for (const id of row.addons) {
      const previous = owner.get(id);
      if (previous !== undefined) {
        issues.push({
          index,
          message:
            previous === index
              ? 'An addon appears twice in this group.'
              : `An addon is already assigned to group ${previous + 1}.`,
        });
      } else if (!allowInherited && !known.has(id)) {
        issues.push({ index, message: 'Remove or replace the missing addon.' });
      }
      owner.set(id, index);
    }
  }
  return issues;
}

/** Remove obsolete assignments when an addon is uninstalled or an old
 * configuration is loaded. A first row relying on implicit membership stays. */
export function pruneGroupAssignments(
  config: GroupConfig,
  keep: (id: string) => boolean
) {
  const rows = config.groups?.groupings;
  if (!rows?.length) return;
  const seen = new Set<string>();
  const groupings = rows.flatMap((group, index) => {
    const addons = group.addons.filter((id) => {
      if (!keep(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    if (
      !addons.length &&
      (index === 0
        ? !unassignedPresets(config).length
        : group.addons.length > 0)
    ) {
      return [];
    }
    return [{ ...group, addons }];
  });
  config.groups = {
    ...config.groups,
    groupings,
    ...(groupings.length ? {} : { enabled: false }),
  };
}
