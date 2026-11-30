import { FraudStatus, GuardianApprovalRequest, GuardianConfig } from '../types';

const GUARDIAN_CONFIG_KEY = 'pipopay_guardian_config_v1';

export const DEFAULT_GUARDIAN_CONFIG: GuardianConfig = {
  enabled: true,
  limit: 500,
  guardianName: 'Rohan - Son',
};

function mirrorGuardianConfigToIndexedDB(config: GuardianConfig): void {
  if (typeof indexedDB === 'undefined') return;
  try {
    const req = indexedDB.open('pipopay_guardian_db', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('settings')) return;
      const tx = db.transaction('settings', 'readwrite');
      tx.objectStore('settings').put({ id: 'guardian_config', ...config });
    };
  } catch {
    // IndexedDB unavailable in restricted contexts; localStorage remains authoritative.
  }
}

export function loadGuardianConfig(): GuardianConfig {
  try {
    const raw = localStorage.getItem(GUARDIAN_CONFIG_KEY);
    if (!raw) {
      localStorage.setItem(GUARDIAN_CONFIG_KEY, JSON.stringify(DEFAULT_GUARDIAN_CONFIG));
      mirrorGuardianConfigToIndexedDB(DEFAULT_GUARDIAN_CONFIG);
      return { ...DEFAULT_GUARDIAN_CONFIG };
    }
    const parsed = JSON.parse(raw);
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      limit:
        typeof parsed.limit === 'number' && parsed.limit >= 100 && parsed.limit <= 10000
          ? parsed.limit
          : DEFAULT_GUARDIAN_CONFIG.limit,
      guardianName:
        typeof parsed.guardianName === 'string' && parsed.guardianName.trim()
          ? parsed.guardianName.trim()
          : DEFAULT_GUARDIAN_CONFIG.guardianName,
    };
  } catch {
    return { ...DEFAULT_GUARDIAN_CONFIG };
  }
}

export function saveGuardianConfig(config: GuardianConfig): GuardianConfig {
  const sanitized: GuardianConfig = {
    enabled: config.enabled,
    limit: Math.min(10000, Math.max(100, Math.round(config.limit))),
    guardianName: config.guardianName.trim() || DEFAULT_GUARDIAN_CONFIG.guardianName,
  };
  try {
    localStorage.setItem(GUARDIAN_CONFIG_KEY, JSON.stringify(sanitized));
    mirrorGuardianConfigToIndexedDB(sanitized);
  } catch {
    // Ignore
  }
  return sanitized;
}

export function requiresGuardianApproval(amount: number, config: GuardianConfig): boolean {
  return config.enabled && amount > config.limit;
}

export function createGuardianApprovalRequest(params: {
  idempotencyKey: string;
  upiId: string;
  legalName: string;
  customNickname?: string;
  amount: number;
  config: GuardianConfig;
  fraudStatus: FraudStatus;
  fraudReasons: string[];
}): GuardianApprovalRequest {
  const recipientDisplay = params.customNickname
    ? `${params.customNickname} (${params.legalName})`
    : params.legalName;

  return {
    id: `greq_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    idempotencyKey: params.idempotencyKey,
    upiId: params.upiId,
    recipientDisplay,
    legalName: params.legalName,
    customNickname: params.customNickname,
    amount: params.amount,
    limitAtRequest: params.config.limit,
    fraudStatus: params.fraudStatus,
    fraudReasons: params.fraudReasons,
    createdAt: new Date().toISOString(),
    status: 'PENDING',
  };
}
