import { Badge, Box, Button, Grid, Heading, Row, Stack, Text } from 'orca';

import { stages, type LegacyStageId, type StageId, type StageState, type StageView } from './model';

const statuses = {
  waiting: { label: '待前置', tone: 'neutral' },
  ready: { label: '可派发', tone: 'accent' },
  queued: { label: '排队中', tone: 'accent' },
  running: { label: '进行中', tone: 'accent' },
  uncertain: { label: '待核对', tone: 'warning' },
  failed: { label: '失败', tone: 'danger' },
  blocked: { label: '阻塞', tone: 'warning' },
  review: { label: '待确认', tone: 'warning' },
  done: { label: '已完成', tone: 'success' },
  skipped: { label: '不适用', tone: 'neutral' },
} as const;

/** Use short labels on graph nodes and the full stage names in their details. */
const nodeLabels: Record<LegacyStageId, string> = {
  clarify: 'PRD 澄清',
  design: '设计基线',
  contract: '接口契约',
  tracking: '埋点口径',
  spec: '实施 Spec',
  cases: '测试用例',
  implement: '实现与 Mock',
  visual: '像素验收',
  e2e: '联调与 E2E',
  analytics: '埋点验证',
};

const discovery = ['clarify', 'design', 'contract', 'tracking'] as const;
const planning = ['spec', 'cases'] as const;
const verification = ['visual', 'e2e', 'analytics'] as const;

type Gate = { label: string; state: 'waiting' | 'review' | 'done'; onPress?: () => void };
type Ports = 1 | 2 | 3 | 4;

export function StageBadge({ status }: { status: StageState }) {
  const { label, tone } = statuses[status];
  return <Badge tone={tone}>{label}</Badge>;
}

/** Draw each port at the centre of its cell, aligned with the stage or gate below it. */
function Stems({ count }: { count: Ports }) {
  return (
    <Grid columns={count} gap="none">
      {Array.from({ length: count }, (_, index) => (
        <Box key={index} align="center">
          <Box width={2} height={10} background="muted" border />
        </Box>
      ))}
    </Grid>
  );
}

/** Join the outer port centres without a fixed pixel width. */
function Rail({ count }: { count: Ports }) {
  if (count === 1) return null;
  return (
    <Grid columns={count} gap="none">
      {Array.from({ length: count }, (_, index) => (
        <Box key={index} direction="row" justify={index === 0 ? 'end' : 'start'}>
          <Box
            width={index === 0 || index === count - 1 ? '50%' : '100%'}
            height={2}
            background="muted"
            border
          />
        </Box>
      ))}
    </Grid>
  );
}

/** A rail joins parallel stages and a second rail fans out to the next ready set. */
function Connector({ from, to }: { from: Ports; to: Ports }) {
  return (
    <Stack gap="none">
      <Stems count={from} />
      <Rail count={from} />
      {(from > 1 || to > 1) && <Stems count={1} />}
      <Rail count={to} />
      <Stems count={to} />
    </Stack>
  );
}

function Checkpoint({ label, state, onPress }: Gate) {
  const tone = statuses[state].tone;
  return (
    <Row justify="center">
      <Box direction="row" gap="sm" align="center" border={tone} radius="full" paddingX="sm">
        {state === 'done' && !onPress ? (
          <Box padding="xs">
            <Badge tone={tone}>{label}</Badge>
          </Box>
        ) : (
          <Button
            icon={state === 'done' ? 'check' : 'flag'}
            variant="ghost"
            size="sm"
            tone={tone}
            disabled={state === 'waiting'}
            onPress={onPress}
          >
            {label}
          </Button>
        )}
        {state !== 'done' && <StageBadge status={state} />}
      </Box>
    </Row>
  );
}

type Props = {
  entries: StageView[];
  selected: StageId | null;
  onSelect: (id: StageId) => void;
  review: Gate;
  signoff: Gate;
};

/** Show the dispatch layers and the two human gates, using live states from the worker. */
export function WorkflowGraph({ entries, selected, onSelect, review, signoff }: Props) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const row = (ids: readonly LegacyStageId[]) => (
    <Grid columns={ids.length as Ports} gap="none">
      {ids.map((id) => {
        const entry = byId.get(id);
        if (!entry) return null;
        const tone = statuses[entry.state].tone;
        const active = selected === id;
        return (
          <Box key={id} paddingX="xs" align="center">
            <Box
              width={ids.length === 1 ? '50%' : '100%'}
              padding="xs"
              gap="xs"
              align="center"
              border={active ? 'accent' : tone}
              background={active ? 'accent' : entry.state === 'skipped' ? 'muted' : 'card'}
              radius="md"
            >
              <Button
                variant="ghost"
                size="xs"
                tooltip={stages[id].label + ' · ' + entry.reason}
                onPress={() => onSelect(id)}
              >
                {nodeLabels[id]}
              </Button>
              <StageBadge status={entry.state} />
            </Box>
          </Box>
        );
      })}
    </Grid>
  );

  return (
    <Box padding="md" border radius="md">
      <Stack gap="md">
        <Row justify="between" align="center" wrap gap="xs">
          <Heading level={3}>工作流</Heading>
          <Text size="xs" muted>
            并行分支 · 点击节点查看详情
          </Text>
        </Row>
        <Stack gap="none">
          {row(discovery)}
          <Connector from={discovery.length} to={planning.length} />
          {row(planning)}
          <Connector from={planning.length} to={1} />
          <Checkpoint {...review} />
          <Connector from={1} to={1} />
          {row(['implement'])}
          <Connector from={1} to={verification.length} />
          {row(verification)}
          <Connector from={verification.length} to={1} />
          <Checkpoint {...signoff} />
        </Stack>
      </Stack>
    </Box>
  );
}

/** Render the effective dependency levels and each requirement's actual edges. */
export function CoordinatedGraph({
  plan,
  entries,
  onSelect,
  review,
  signoff,
}: Omit<Props, 'selected'> & {
  plan: import('./plan').Plan;
}) {
  const depths = new Map<StageId, number>();
  const lookup = new Map(plan.nodes.map((node) => [node.id, node]));
  const view = new Map(entries.map((entry) => [entry.id, entry]));
  return (
    <Box padding="md" border radius="md">
      <Stack gap="md">
        <Heading level={3}>实际工作流</Heading>
        {(['plan', 'build', 'verify'] as const).map((phase) => {
          const nodes = plan.nodes.filter((node) => node.phase === phase);
          const rows = new Map<number, typeof nodes>();
          for (const node of nodes) {
            const depth = node.enabled
              ? Math.max(
                  0,
                  ...node.needs
                    .filter((id) => lookup.get(id)?.enabled)
                    .map((id) => (depths.has(id) ? (depths.get(id) ?? 0) + 1 : 0)),
                )
              : 0;
            depths.set(node.id, depth);
            rows.set(depth, [...(rows.get(depth) ?? []), node]);
          }
          return (
            <Stack key={phase} gap="xs">
              <Heading level={3}>
                {phase === 'plan'
                  ? '资料与方案'
                  : phase === 'build'
                    ? '实现与集成'
                    : '测试环境验收'}
              </Heading>
              {[...rows]
                .sort(([left], [right]) => left - right)
                .map(([level, row]) => (
                  <Stack key={level} gap="xs">
                    {level > 0 && <Connector from={1} to={1} />}
                    <Row wrap gap="xs">
                      {row.map((node) => (
                        <Box key={node.id} padding="xs" gap="xs" border radius="md">
                          <Button size="xs" variant="ghost" onPress={() => onSelect(node.id)}>
                            {node.label}
                          </Button>
                          <StageBadge
                            status={
                              view.get(node.id)?.state ?? (node.enabled ? 'waiting' : 'skipped')
                            }
                          />
                          {node.needs.length > 0 && (
                            <Text size="xs" muted>
                              {node.needs.map((id) => lookup.get(id)?.label ?? id).join('、')} →{' '}
                              {node.label}
                            </Text>
                          )}
                        </Box>
                      ))}
                    </Row>
                  </Stack>
                ))}
              {phase === 'plan' && <Checkpoint {...review} />}
              {phase === 'verify' && <Checkpoint {...signoff} />}
            </Stack>
          );
        })}
      </Stack>
    </Box>
  );
}
