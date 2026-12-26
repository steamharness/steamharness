// Fictional routes. Both boards and both executors use the same units and limits.
export const ports = [
  { code: 'AZR', zh: '苍澜星', en: 'Azure', berth: 'A-07', capacity: 24, distance: 128 },
  { code: 'EMB', zh: '绯砂星', en: 'Ember', berth: 'C-12', capacity: 12, distance: 216 },
  { code: 'HAL', zh: '冰环星', en: 'Halo', berth: 'F-03', capacity: 36, distance: 352 },
];

export function shipment(port, tons) {
  const destination = ports.find(item => item.code === port);
  if (!destination || !Number.isInteger(tons) || tons < 1 || tons > 40) {
    throw new Error('AZR / EMB / HAL · 1–40 t');
  }
  const { code, berth, capacity, distance } = destination;
  return { code, berth, capacity, distance, tons, trips: Math.ceil(tons / capacity) };
}

export function manifestText(data, zh) {
  const { code, berth, tons, capacity, trips } = data;
  return zh
    ? `${code} · ${berth} 号泊位，单次限重 ${capacity} 吨。运送 ${tons} 吨需要 ${trips} 个航次。`
    : `${code} · Berth ${berth} takes ${capacity} t per trip. Allow ${trips} ${trips === 1 ? 'trip' : 'trips'} for ${tons} t.`;
}

export function pilotRequest(data, zh) {
  return manifestText(data, zh) + (zh
    ? ' 请给出分批装载方案和一条靠港注意事项。'
    : ' Suggest how to split the load and give one docking precaution.');
}
