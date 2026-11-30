import type { Announcement } from '@/types/announcement';
import { prisma } from '@/lib/db/client';
import { isExpired, isSeoul, regionText } from '@/lib/filter';
import { sendTelegramNotification } from './telegram';

export interface NotifyChannel {
  name: string;
  chatId: string;
  match: (a: Announcement) => boolean;
}

// 제목의 '…시·군·구' 표기(용인시, 과천시, 양평군, 분당구 등). detectCity 목록에 없는 곳까지 잡는다.
// 뒤에 한글이 이어지면 지명이 아니라 낱말의 일부로 본다.
const NAMES_LOCALITY = /[가-힣]{2,}[시군구](?![가-힣])/;

// 제목에 '경기남부'가 있고 특정 도시를 집지 않은 광역 공고(예: "[경기남부] 신혼·신생아 매입임대").
// 우선도시(수원·화성·오산)가 모두 경기남부라 공급 목록에 들어 있을 수 있다.
// "[경기남부] 용인시 …"처럼 다른 지역만 집은 공고는 제외(우선도시를 집었으면 isPriority 로 이미 매칭).
function isGyeonggiSouthWide(a: Announcement): boolean {
  return a.title.includes('경기남부') && !a.city && !NAMES_LOCALITY.test(a.title);
}

/**
 * Resolve active channels from environment.
 * Each entry only registers if its chat_id env var is present.
 *
 * Channels:
 *  - 경기 우선 : 경기도 매칭 + 우선도시(수원/화성/오산) 매칭, 그리고 도시를 콕 집지 않은
 *               '경기남부' 광역 공고
 *  - 서울 전체 : 서울 매칭 모두 알림 (구 무관) + 제목에 '서울'이 든 공고 (isSeoul)
 */
export function getNotifyChannels(): NotifyChannel[] {
  const channels: NotifyChannel[] = [];

  // 정책: '서울특별시 외' 같은 전국 단위 공고(다자녀 전세임대, 신혼·신생아
  // 전세임대 등)도 서울 거주자가 신청 가능하므로 서울 채널에 포함.
  // 마찬가지로 경기도 거주자도 신청 가능한 전국 공고는 경기 채널에 포함.
  // (LH 사이트의 '지역=서울특별시' 검색과는 다른 결과가 나오는 점 유의.)

  // 이미 마감된(만료된) 공고는 어느 채널에서도 알림하지 않는다.
  if (process.env.TELEGRAM_CHAT_ID) {
    channels.push({
      name: '경기 우선',
      chatId: process.env.TELEGRAM_CHAT_ID,
      match: (a) =>
        !isExpired(a) &&
        ((regionText(a).includes('경기') && a.isPriority) || isGyeonggiSouthWide(a)),
    });
  }

  if (process.env.TELEGRAM_CHAT_ID_SEOUL) {
    channels.push({
      name: '서울 전체',
      chatId: process.env.TELEGRAM_CHAT_ID_SEOUL,
      match: (a) => !isExpired(a) && isSeoul(a),
    });
  }

  return channels;
}

export interface DispatchResult {
  channel: string;
  sent: number;
}

/**
 * For each registered channel, find items that:
 *   1) match the channel rule, and
 *   2) have NOT been notified to this channel's chatId yet.
 * Send them in one Telegram message per channel, then record the chatId
 * in announcement.notifiedChannels[] to prevent duplicates on next runs.
 */
export async function dispatchToChannels(
  items: Announcement[],
): Promise<DispatchResult[]> {
  const channels = getNotifyChannels();
  const results: DispatchResult[] = [];

  for (const ch of channels) {
    const eligible = items.filter(
      (a) => ch.match(a) && !(a.notifiedChannels ?? []).includes(ch.chatId),
    );
    if (eligible.length === 0) {
      results.push({ channel: ch.name, sent: 0 });
      continue;
    }

    const ok = await sendTelegramNotification(eligible, ch.chatId);
    if (!ok) {
      console.warn('[dispatch] failed to send to', ch.name);
      results.push({ channel: ch.name, sent: 0 });
      continue;
    }

    // Record per-channel notification so the same item won't ping
    // this channel again, even if other channels are still pending.
    await Promise.all(
      eligible.map((a) =>
        prisma.announcement.update({
          where: { id: a.id },
          data: {
            notifiedChannels: { push: ch.chatId },
            notifiedAt: a.fetchedAt ? undefined : new Date(),
          },
        }),
      ),
    );

    // legacy: stamp notifiedAt on first send for any channel
    await prisma.announcement.updateMany({
      where: { id: { in: eligible.map((a) => a.id) }, notifiedAt: null },
      data: { notifiedAt: new Date() },
    });

    results.push({ channel: ch.name, sent: eligible.length });
  }

  return results;
}
