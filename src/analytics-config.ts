import { safeProjectPath } from './config';

export type DataSource = {
  dataset: string;
  timeField: string;
  timeUnit: 'seconds' | 'milliseconds' | 'datetime';
  timezone: string;
  filter: Record<string, string>;
  readonlyEntry?: string;
};

export type AnalyticsConfig = {
  adapter: 'project' | 'sensors' | 'guanlu' | 'sensors-guanlu';
  key: string;
  slaSeconds: number;
  metadata?: boolean;
  allowBrowserRetries?: boolean;
  primary: DataSource;
  secondary?: DataSource;
};

export function validateAnalyticsConfig(value: AnalyticsConfig, parity: boolean): void {
  const name = /^[\w.-]{1,150}$/;
  if (
    !value ||
    !['project', 'sensors', 'guanlu', 'sensors-guanlu'].includes(value.adapter) ||
    (value.adapter !== 'project' && parity !== (value.adapter === 'sensors-guanlu')) ||
    typeof value.key !== 'string' ||
    !name.test(value.key) ||
    !Number.isSafeInteger(value.slaSeconds) ||
    value.slaSeconds < 0 ||
    value.slaSeconds > 7 * 86400 ||
    (value.metadata !== undefined && typeof value.metadata !== 'boolean') ||
    (value.allowBrowserRetries !== undefined && typeof value.allowBrowserRetries !== 'boolean') ||
    Boolean(value.secondary) !== parity ||
    (value.adapter === 'sensors-guanlu' &&
      (value.key !== 'sensors_event_id' || value.allowBrowserRetries))
  ) throw new Error('埋点适配器、关联键或入库 SLA 配置无效');

  if (value.adapter === 'sensors-guanlu' && !Object.keys(value.secondary?.filter ?? {}).length)
    throw new Error('观鹿测试数据源须明确站点或环境过滤条件');
  for (const source of [value.primary, ...(value.secondary ? [value.secondary] : [])]) {
    if (
      !source ||
      typeof source.dataset !== 'string' || !name.test(source.dataset) ||
      typeof source.timeField !== 'string' || !name.test(source.timeField) ||
      !['seconds', 'milliseconds', 'datetime'].includes(source.timeUnit) ||
      typeof source.timezone !== 'string' ||
      (source.readonlyEntry !== undefined && !safeProjectPath(source.readonlyEntry)) ||
      !source.filter || typeof source.filter !== 'object' || Array.isArray(source.filter) ||
      !Object.entries(source.filter).every(([key, item]) =>
        name.test(key) && typeof item === 'string' && /^[\w.-]{1,150}$/.test(item),
      )
    ) throw new Error('请登记测试库表、时间单位、时区和站点环境过滤条件');
    try {
      new Intl.DateTimeFormat('en', { timeZone: source.timezone });
    } catch {
      throw new Error('埋点数据源须使用有效时区');
    }
  }
}
