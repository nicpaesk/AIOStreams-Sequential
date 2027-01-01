import React, { useCallback } from 'react';
import { useParentInheritance, useUserData } from '@/context/userData';
import { useStatus } from '@/context/status';
import {
  fetchingStrategy,
  groupConfigIssues,
  unassignedPresets,
} from '../../../../../../core/src/utils/group-config';
import { SettingsCard } from '../../../shared/settings-card';
import {
  ItemActions,
  SortableList,
  SortableRow,
  rowActionsClass,
  useSortableRows,
} from '../../../shared/sortable-rows';
import { Select } from '@aiostreams/ui/select';
import { Switch } from '@aiostreams/ui/switch';
import { TextInput } from '@aiostreams/ui/text-input';
import { Combobox } from '@aiostreams/ui/combobox';
import { Button } from '@aiostreams/ui/button';
import { FaPlus } from 'react-icons/fa';
import { UserData } from '@aiostreams/core';

type Grouping = NonNullable<
  NonNullable<UserData['groups']>['groupings']
>[number];

/** Group 1 has nothing before it to test, so its condition is never read. */
const FIRST_GROUP_CONDITION = 'true';

function GroupList() {
  const { userData, setUserData } = useUserData();
  const { status } = useStatus();
  const groupings = userData.groups?.groupings ?? [];
  const inheriting =
    userData.parentConfig?.mergeStrategies?.presets === 'extend';
  const issues = groupConfigIssues(userData, inheriting);
  const metadata = new Map(
    status?.settings.presets.map((preset) => [preset.ID, preset])
  );
  const labels = new Map(
    userData.presets.map((preset) => {
      const meta = metadata.get(preset.type);
      const name = preset.options.name || meta?.NAME || preset.type;
      const resources = preset.options.resources ?? meta?.SUPPORTED_RESOURCES;
      const disabled = !preset.enabled || meta?.DISABLED?.disabled;
      const suffix = disabled
        ? ' (disabled)'
        : resources?.length && !resources.includes('stream')
          ? ' (no streams)'
          : '';
      return [preset.instanceId, `${name}${suffix}`];
    })
  );
  const implicit = unassignedPresets(userData).map((preset) =>
    labels.get(preset.instanceId)
  );

  const setGroupings = useCallback(
    (newGroups: Grouping[]) => {
      const normalized = [...newGroups];
      if (normalized.length > 0 && !normalized[0].condition) {
        normalized[0] = { ...normalized[0], condition: FIRST_GROUP_CONDITION };
      }
      setUserData((prev) => ({
        ...prev,
        groups: { ...prev.groups, groupings: normalized },
      }));
    },
    [setUserData]
  );

  const rows = useSortableRows(groupings, setGroupings);

  const updateGroup = (index: number, updates: Partial<Grouping>) => {
    setGroupings(
      groupings.map((group, i) =>
        i === index ? { ...group, ...updates } : group
      )
    );
  };

  // An addon belongs to at most one group, so only the ones this group already
  // holds and the ones no group has claimed are offered.
  const getAvailablePresets = (currentGroupIndex: number) => {
    const presetsInOtherGroups = new Set(
      groupings.flatMap((group, idx) =>
        idx !== currentGroupIndex ? group.addons : []
      )
    );

    // Imported duplicate or obsolete IDs must stay visible and removable.
    const selected = groupings[currentGroupIndex].addons;
    const ids = new Set([...labels.keys(), ...selected]);
    return [...ids]
      .filter((id) => !presetsInOtherGroups.has(id) || selected.includes(id))
      .map((id) => {
        const label =
          labels.get(id) ?? (inheriting ? 'Inherited addon' : 'Missing addon');
        return { label, value: id, textValue: label };
      });
  };

  return (
    <>
      <div className="text-sm text-gray-300 mb-2">
        Unassigned addons join Group 1 automatically. Groups with no enabled
        addons that serve streams for this title are skipped.
      </div>
      <SortableList rows={rows}>
        {groupings.map((group, index) => {
          const key = rows.keyAt(index);
          return (
            <SortableRow key={key} id={key}>
              <div className={rowActionsClass}>
                <ItemActions rows={rows} index={index} />
              </div>
              <div className="md:flex-[2] min-w-0 md:self-start">
                <Combobox
                  multiple
                  label={`Group ${index + 1} addons`}
                  value={group.addons}
                  options={getAvailablePresets(index)}
                  emptyMessage="You haven't installed any addons yet or they are already in a group"
                  placeholder="Select addons"
                  onValueChange={(value) => {
                    updateGroup(index, { addons: value });
                  }}
                />
                {index === 0 && implicit.length > 0 && (
                  <p className="mt-1 text-xs text-gray-300 break-words">
                    <strong>Automatic</strong> · {implicit.join(', ')}
                  </p>
                )}
              </div>
              <div className="md:flex-[3] min-w-0 md:self-start">
                <TextInput
                  // Group 1 reads as `true` whatever it stores, so a condition
                  // carried up from a lower position survives being moved back.
                  value={index === 0 ? FIRST_GROUP_CONDITION : group.condition}
                  disabled={index === 0}
                  label={
                    index === 0
                      ? 'No condition'
                      : `Group ${index + 1} condition`
                  }
                  placeholder="count(totalStreams) < 4"
                  onValueChange={(value) => {
                    updateGroup(index, { condition: value });
                  }}
                />
                {issues
                  .filter((issue) => issue.index === index)
                  .map(({ message }, i) => (
                    <p
                      key={i}
                      role="alert"
                      className="mt-1 text-xs text-amber-300"
                    >
                      {message}
                    </p>
                  ))}
              </div>
            </SortableRow>
          );
        })}
      </SortableList>

      <div className="mt-2 flex gap-2 items-center">
        <Button
          size="sm"
          intent="primary-subtle"
          leftIcon={<FaPlus aria-hidden />}
          onClick={() =>
            setGroupings([
              ...groupings,
              {
                addons: [],
                condition: groupings.length
                  ? 'count(totalStreams) < 4'
                  : FIRST_GROUP_CONDITION,
              },
            ])
          }
        >
          Add group
        </Button>
        {!groupings.length && (
          <span className="text-sm text-[--muted]">
            Add a group or choose Default.
          </span>
        )}
      </div>
    </>
  );
}

export function AddonFetchingBehaviorCard() {
  const { userData, setUserData } = useUserData();
  const { isInherited } = useParentInheritance();
  const mode = fetchingStrategy(userData);
  const sequential = userData.groups?.behaviour === 'sequential';
  const prefetch = sequential && userData.groups?.prefetch === true;
  const extending =
    userData.parentConfig?.mergeStrategies?.presets === 'extend';

  if (isInherited('presets')) {
    return (
      <SettingsCard title="Addon Fetching Strategy" id="fetchStrategy">
        <p className="text-sm">
          This configuration uses its parent’s addon strategy. To choose a
          different strategy, change Addons to Extend or Override under Parent
          Configuration.
        </p>
      </SettingsCard>
    );
  }

  const handleModeChange = (newMode: string) => {
    setUserData((prev) => ({
      ...prev,
      groups: {
        ...prev.groups,
        enabled: newMode === 'groups',
      },
      dynamicAddonFetching: {
        ...prev.dynamicAddonFetching,
        enabled: newMode === 'dynamic',
      },
    }));
  };

  const descriptions = {
    default:
      'Fetch from all addons simultaneously and wait for all addons to finish fetching before returning results.',
    groups:
      'Arrange your addons in order of preference. Addons within a group run together.',
    dynamic:
      'All addons start fetching at the same time. As soon as any addon returns results, the exit condition is evaluated. If the condition is met, results are returned immediately and any remaining addon results are ignored.',
  };

  const conditionFailureDescriptions = {
    stop: 'Discard this group and every group after it, including any results they had already returned.',
    skip: "Discard this group, then carry on checking the remaining groups' conditions as normal. A later group is included only if its condition passes and it has already finished. Nothing is waited on.",
    includeFinished:
      'Include this group and every group after it that has already finished, ignoring their conditions. Nothing is waited on.',
  };

  const placeholderExitConditions = [
    'count(resolution(totalStreams, "2160p")) > 0 or totalTimeTaken > 5000',
    "queryType == 'anime.series' ? (count(resolution(totalStreams, '1080p')) > 0 or totalTimeTaken > 5000) : false",
    "'addon' in queriedAddons and (totalTimeTaken >= 6000 or count(totalStreams) >= 5)",
    "count(seeders(size(totalStreams, '5GB', '20GB'), 50)) > 0",
    "queryType == 'movie' ? count(cached(resolution(totalStreams, '2160p'))) > 0 : count(resolution(totalStreams, '1080p')) >= 2",
    "count(cached(quality(totalStreams, 'Bluray REMUX', 'Bluray', 'WEB-DL'))) > 0",
  ];

  return (
    <SettingsCard
      title="Addon Fetching Strategy"
      id="fetchStrategy"
      description="Choose how streams are fetched from your addons"
    >
      {extending && (
        <p className="text-sm text-amber-300">
          {userData.groups || userData.dynamicAddonFetching
            ? 'Your strategy also applies to inherited addons. Unassigned inherited addons join group 1 when Groups is active.'
            : 'The parent’s strategy is active until you select your own.'}
        </p>
      )}
      <Select
        label="Strategy"
        value={mode}
        onValueChange={handleModeChange}
        options={[
          { label: 'Default', value: 'default' },
          { label: 'Dynamic', value: 'dynamic' },
          { label: 'Groups', value: 'groups' },
        ]}
      />

      <div className="text-sm text-[--muted] mt-2 mb-4">
        {descriptions[mode]}
      </div>

      {mode === 'groups' && (
        <>
          <Select
            label="Group Behaviour"
            value={userData.groups?.behaviour ?? 'parallel'}
            onValueChange={(value) => {
              setUserData((prev) => ({
                ...prev,
                groups: {
                  ...prev.groups,
                  behaviour: value as 'sequential' | 'parallel',
                },
              }));
            }}
            options={[
              { label: 'Parallel', value: 'parallel' },
              { label: 'Sequential', value: 'sequential' },
            ]}
            help={
              !sequential
                ? 'Start all groups together. Conditions decide which results to include and how long to wait.'
                : prefetch
                  ? 'The version picker shows one group at a time. Other searches still run groups in order and stop at the first false condition.'
                  : 'Start one group at a time. A false condition stops automatic fetching for that group and all later groups.'
            }
          />

          {sequential && (
            <div className="space-y-1 rounded-lg border border-[--border] px-3 py-2">
              <Switch
                side="right"
                label="Prefetch groups in the app"
                value={prefetch}
                onValueChange={(value) =>
                  setUserData((prev) => ({
                    ...prev,
                    groups: { ...prev.groups, prefetch: value },
                  }))
                }
              />
              <p className="text-sm text-gray-300">
                The AIOStreams app’s version picker starts all eligible groups
                together when enabled. This can increase addon traffic even if
                you never select <strong>Show more</strong>.
              </p>
              {prefetch && (
                <p className="text-sm text-gray-300">
                  Only the first eligible group appears initially, even if it
                  returns nothing. <strong>Show more</strong> reveals one more
                  group in order, waiting for it if needed. The picker ignores
                  group conditions.
                </p>
              )}
            </div>
          )}

          {sequential ? (
            <Select
              label={
                prefetch
                  ? 'Condition input for other searches'
                  : 'Condition input'
              }
              value={userData.groups?.conditionInput ?? 'candidates'}
              onValueChange={(value) => {
                setUserData((prev) => ({
                  ...prev,
                  groups: {
                    ...prev.groups,
                    conditionInput: value as 'candidates' | 'batches',
                  },
                }));
              }}
              options={[
                { label: 'Filtered candidates', value: 'candidates' },
                { label: 'Group batches (legacy)', value: 'batches' },
              ]}
              help={
                userData.groups?.conditionInput === 'batches'
                  ? 'Count each filtered batch before removing duplicates or applying stream expressions. Repeated results can stop a fallback early.'
                  : 'Use your deduplication rules and required and excluded stream expressions before checking conditions. Final playback checks and result limits can still reduce the list.'
              }
            />
          ) : (
            <Select
              label="When a Condition Fails"
              value={userData.groups?.onConditionFailure ?? 'stop'}
              onValueChange={(value) => {
                setUserData((prev) => ({
                  ...prev,
                  groups: {
                    ...prev.groups,
                    onConditionFailure: value as
                      'stop' | 'skip' | 'includeFinished',
                  },
                }));
              }}
              options={[
                { label: 'Stop', value: 'stop' },
                { label: 'Skip group and keep checking', value: 'skip' },
                {
                  label: 'Keep everything already finished',
                  value: 'includeFinished',
                },
              ]}
              help={
                conditionFailureDescriptions[
                  userData.groups?.onConditionFailure ?? 'stop'
                ]
              }
            />
          )}

          <GroupList />
          {sequential && (
            <p className="text-sm">
              {!prefetch && (
                <>
                  In the AIOStreams web app, <strong>Search next group</strong>{' '}
                  runs one more eligible group even if its condition
                  failed.{' '}
                </>
              )}
              <strong>Search again</strong> restarts the search.
            </p>
          )}
          <details className="text-sm text-gray-300">
            <summary className="cursor-pointer">
              Conditions, timing and troubleshooting
            </summary>
            <div className="mt-2 space-y-2 break-words">
              <p>
                <code>count(totalStreams) &lt; 4</code> checks for fewer than
                four results so far. Use <code>previousStreams</code> for the
                last group alone. Each condition must return true or false.
              </p>
              <p>
                <code>previousGroupTimeTaken</code> and{' '}
                <code>totalTimeTaken</code> measure milliseconds. Conditions run
                between groups and cannot interrupt a slow addon. Set its
                timeout in the addon editor.
              </p>
              {sequential && (
                <p>
                  Open <strong>Group details</strong> in the web app’s stream
                  picker to see addon names, status, elapsed time and batch
                  counts. These counts can include duplicates removed from the
                  candidate list.
                </p>
              )}
              <a
                href="https://aiostreams.org/guides/groups"
                target="_blank"
                rel="noopener noreferrer"
                className="text-[--brand] hover:underline"
              >
                Group condition examples
              </a>
            </div>
          </details>
        </>
      )}

      {mode === 'dynamic' && (
        <TextInput
          label="Exit Condition"
          placeholder={
            placeholderExitConditions[
              Math.floor(Math.random() * placeholderExitConditions.length)
            ]
          }
          value={userData.dynamicAddonFetching?.condition ?? ''}
          onValueChange={(value) => {
            setUserData((prev) => ({
              ...prev,
              dynamicAddonFetching: {
                ...prev.dynamicAddonFetching,
                condition: value,
              },
            }));
          }}
          help={
            <p>
              Write the condition using{' '}
              <a
                href="https://aiostreams.org/reference/stream-expressions"
                target="_blank"
                rel="noopener noreferrer"
                className="text-[--brand] hover:underline"
              >
                Stream Expression Language (SEL)
              </a>
              . The following variables are available:
              <ul className="list-disc list-inside space-y-1 ml-2 mt-2">
                <li>
                  <code>totalStreams</code>: The streams found so far, after
                  filtering and removing duplicates
                </li>
                <li>
                  <code>totalTimeTaken</code>: The time taken so far, in
                  milliseconds
                </li>
                <li>
                  <code>queryType</code>: The type of query: 'movie', 'series',
                  'anime.movie' or 'anime.series'
                </li>
                <li>
                  <code>queriedAddons</code>: The addons that have been queried.
                  Tip: use the <code>in</code> operator to check if a specific
                  addon has been queried.
                </li>
                <li>
                  <code>allAddons</code>: All addons that were intended to be
                  used for that query.
                </li>
              </ul>
            </p>
          }
        />
      )}
    </SettingsCard>
  );
}
