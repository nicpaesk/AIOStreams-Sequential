import React from 'react';
import { t, plural } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { BiChevronDown, BiSearch } from 'react-icons/bi';
import type { GroupTrace, PlaybackGroups } from '@aiostreams/core';
import { Button } from '@aiostreams/ui/button';
import { focusOn } from '@/lib/input';

function statusText(row: GroupTrace, prefetch: boolean, waiting: boolean) {
  switch (row.status) {
    case 'automatic':
      return prefetch ? t`Shown first` : t`Automatic`;
    case 'manual':
      return prefetch ? t`Shown on request` : t`Manual`;
    case 'hidden':
      return waiting ? t`Waiting for results…` : t`Hidden`;
    case 'ineligible':
      return t`No applicable addons`;
    case 'stopped':
      return t`Condition not met`;
    case 'invalid':
      return t`Condition error`;
    case 'pending':
      return t`Not searched`;
  }
}

function progressText(
  { nextGroup, remaining, prefetch }: PlaybackGroups,
  available: boolean,
  advancing: boolean
) {
  if (advancing && nextGroup !== undefined) {
    return prefetch
      ? t`Waiting for group ${nextGroup}…`
      : t`Searching group ${nextGroup}…`;
  }
  if (!available) {
    if (remaining) return t`Search again to continue`;
    return prefetch ? t`All groups shown` : t`All groups searched`;
  }
  return prefetch
    ? plural(remaining, {
        one: '# group hidden',
        other: '# groups hidden',
      })
    : plural(remaining, {
        one: '# group left',
        other: '# groups left',
      });
}

export function GroupActions({
  groups,
  busy,
  advancing,
  advance,
}: {
  groups: PlaybackGroups;
  busy: boolean;
  advancing: boolean;
  advance: (step: string) => void;
}) {
  const [opened, setOpened] = React.useState(false);
  const details = React.useRef<HTMLButtonElement>(null);
  const panel = React.useId();
  const { nextGroup, trace, token, expiresAt, prefetch = false } = groups;
  const action = prefetch ? t`Show more` : t`Search next group`;
  const hint = React.useId();
  const [expired, setExpired] = React.useState<string>();
  React.useEffect(() => {
    if (!token || !expiresAt) return;
    const timer = setTimeout(
      () => setExpired(token),
      Math.max(0, expiresAt - Date.now())
    );
    return () => clearTimeout(timer);
  }, [token, expiresAt]);

  const available =
    nextGroup !== undefined && !!token && (advancing || expired !== token);
  // If the last click removes its own button, leave remote focus on the
  // adjacent details control. Never steal it from someone browsing the list.
  const next = React.useRef<HTMLButtonElement>(null);
  React.useLayoutEffect(() => {
    const button = next.current;
    return () => {
      if (button && document.activeElement === button) {
        const fallback = details.current;
        requestAnimationFrame(() => {
          if (fallback?.isConnected && document.activeElement === document.body)
            focusOn(fallback);
        });
      }
    };
  }, [available]);
  return (
    <div data-ui="versions-groups" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {available && (
          <Button
            ref={next}
            data-ui="versions-action"
            data-name="search-next-group"
            aria-label={action}
            aria-describedby={prefetch ? hint : undefined}
            title={
              prefetch
                ? t`Show group ${nextGroup} when it’s ready`
                : t`Search group ${nextGroup} even if its condition was not met`
            }
            size="sm"
            intent="white"
            className="rounded-full"
            leftIcon={prefetch ? <BiChevronDown /> : <BiSearch />}
            loading={advancing}
            disabled={busy && !advancing}
            onClick={() => advance(token)}
          >
            {action}
            {!prefetch && (
              <span className="ms-1.5 opacity-60">{nextGroup}</span>
            )}
          </Button>
        )}
        <Button
          ref={details}
          data-name="group-details"
          size="sm"
          intent="gray-subtle"
          className="rounded-full"
          rightIcon={<BiChevronDown className={opened ? 'rotate-180' : ''} />}
          aria-controls={panel}
          aria-expanded={opened}
          onClick={() => setOpened(!opened)}
        >
          <Trans>Group details</Trans>
        </Button>
        <span className="text-xs text-[--muted]" role="status">
          {progressText(groups, available, advancing)}
        </span>
      </div>
      {prefetch && available && (
        <p id={hint} className="text-xs text-[--muted]">
          <Trans>
            All groups start together. Show more reveals the next group when
            it’s ready.
          </Trans>
        </p>
      )}
      <ol
        id={panel}
        hidden={!opened}
        tabIndex={opened ? 0 : -1}
        className="max-h-[22vh] space-y-2 overflow-auto rounded-xl bg-black/40 p-3 text-xs"
      >
        {trace.map((row) => {
          const { group, count, elapsedMs } = row;
          return (
            <li key={group} className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <strong>
                  <Trans>Group {group}</Trans>
                </strong>
                <span className="ms-2 text-gray-300">
                  {statusText(row, prefetch, advancing && group === nextGroup)}
                </span>
                {!!row.addons.length && (
                  <div className="mt-0.5 break-words text-[--muted]">
                    {row.addons.join(', ')}
                  </div>
                )}
              </div>
              {(count !== undefined || elapsedMs !== undefined) && (
                <span className="shrink-0 text-gray-300">
                  {count !== undefined &&
                    plural(count, { one: '# stream', other: '# streams' })}
                  {count !== undefined && elapsedMs !== undefined && ' · '}
                  {elapsedMs !== undefined && <Trans>{elapsedMs} ms</Trans>}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
