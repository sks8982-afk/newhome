import * as cheerio from 'cheerio';
import { createHash } from 'node:crypto';
import type { Announcement, HousingType } from '@/types/announcement';
import { detectCity } from '@/lib/regions';
import { mapLimit } from '@/lib/util/concurrency';

const LH_BASE = 'https://apply.lh.or.kr';
const LH_LIST_PATH = `${LH_BASE}/lhapply/apply/wt/wrtanc/selectWrtancList.do`;
const LH_MAIN_URL = `${LH_BASE}/lhapply/main.do`;
const LH_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.8',
  Referer: LH_MAIN_URL,
};
// 수집 대상 LH 공고 메뉴 (목록 테이블 구조는 동일)
//   mi=1026: 임대주택(행복주택·국민임대·영구임대·공공임대 등)
//   mi=1027: 분양주택(분양주택·공공분양·신혼희망타운 등)
const LH_MENUS = ['1026', '1027'] as const;
const MAX_PAGES = 5;
const PAGE_SIZE = 50;

function buildListUrl(mi: string, page?: number): string {
  const paging = page ? `&currPage=${page}` : '';
  return `${LH_LIST_PATH}?mi=${mi}${paging}`;
}

const HOUSING_TYPE_KEYWORDS: Array<[string, HousingType]> = [
  // LH 유형 열이 '매입임대'·'전세임대'인 공고. 제목에 '분양전환'(든든전세)이나 '행복주택' 같은
  // 다른 키워드가 섞여 있어도 LH 분류를 따르도록 가장 먼저 검사한다.
  // 든든전세는 LH 유형 열도 '매입임대'다. 제목만 남은 기존 행을 위해 따로 둔다.
  ['든든전세', '매입임대'],
  ['매입임대', '매입임대'],
  ['전세임대', '전세임대'],
  ['행복주택', '행복주택'],
  ['신혼희망', '신혼희망타운'],
  ['국민임대', '국민임대'],
  ['영구임대', '영구임대'],
  ['공공임대', '공공임대'],
  // LH 목록의 유형 열은 공공분양도 '분양주택'으로만 표기해(일반매각과 구분 X) 제목으로 판별.
  // 이익공유형 = 뉴:홈 나눔형 공공분양. '분양'보다 먼저 검사해야 한다.
  ['공공분양', '공공분양'],
  ['이익공유형', '공공분양'],
  ['분양', '분양주택'],
];

function sha1(input: string): string {
  return createHash('sha1').update(input).digest('hex').slice(0, 16);
}

export function detectHousingType(typeText: string, title: string): HousingType {
  const haystack = `${typeText} ${title}`;
  for (const [keyword, type] of HOUSING_TYPE_KEYWORDS) {
    if (haystack.includes(keyword)) return type;
  }
  return '기타';
}

// 주택이 아닌 LH 공고(단지 내 가정어린이집 운영자 모집). LH 유형 열이 '가정어린이집'이다.
// 제목에 '행복주택' 등이 들어 있어 유형 키워드로는 못 거른다. 제목 조건은 유형 열이 없는 기존 행용.
export function isNonHousing(typeText: string, title: string): boolean {
  return typeText.includes('어린이집') || /어린이집.*운영/.test(title);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// "2026.10.12 ~ 2026.10.13", "2026.09.29 09:00 ~ ..." 등에서 앞쪽 날짜만 뽑는다.
function firstDate(raw: string): string | undefined {
  const m = raw.match(/(\d{4})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})/);
  if (!m) return undefined;
  const iso = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return ISO_DATE.test(iso) ? iso : undefined;
}

// 신청(접수) 시작일 파서 버전. 올리면 기존 행을 한 번씩 다시 읽는다.
// (파서를 개선했는데 scheduleTried 플래그 때문에 영영 재수집되지 않는 걸 막는다.)
export const LH_SCHEDULE_PARSER_VERSION = 7;

function normalizeDate(raw: string): string {
  // "2026.04.28" -> "2026-04-28"
  const trimmed = raw.trim().replace(/\s+/g, '');
  if (/^\d{4}\.\d{2}\.\d{2}$/.test(trimmed)) {
    return trimmed.replace(/\./g, '-');
  }
  return trimmed;
}

function cleanTitle(raw: string): string {
  // "1일전" 같은 시간 라벨 제거 + 공백 정규화
  return raw
    .replace(/\s+/g, ' ')
    .replace(/\s*\d+일전\s*$/, '')
    .replace(/\s*NEW\s*$/i, '')
    .trim();
}

interface RawRow {
  noticeNo: string;
  typeText: string;
  title: string;
  region: string;
  postedAt: string;
  applyEnd: string;
  status: string;
  detailUrl: string;
}

// 공고 상세 URL 패턴 (LH 청약플러스 클라이언트 JS 분석 결과):
//   data-id1 -> panId          (공고 고유 ID, 16자리 숫자)
//   data-id2 -> ccrCnntSysDsCd
//   data-id3 -> uppAisTpCd
//   data-id4 -> aisTpCd
function buildDetailUrl(
  mi: string,
  d1: string,
  d2: string,
  d3: string,
  d4: string,
): string {
  const params = new URLSearchParams({
    ccrCnntSysDsCd: d2,
    panId: d1,
    aisTpCd: d4,
    uppAisTpCd: d3,
    mi,
    panKdCd: '',
    otxtPanId: '',
  });
  return `${LH_BASE}/lhapply/apply/wt/wrtanc/selectWrtancInfo.do?${params.toString()}`;
}

function parseList(html: string, mi: string): RawRow[] {
  const $ = cheerio.load(html);
  const rows: RawRow[] = [];

  $('table tbody tr').each((_, tr) => {
    const tds = $(tr).find('td');
    if (tds.length < 8) return;

    const titleAnchor = $(tds[2]).find('a.wrtancInfoBtn').first();
    const d1 = titleAnchor.attr('data-id1') ?? '';
    const d2 = titleAnchor.attr('data-id2') ?? '';
    const d3 = titleAnchor.attr('data-id3') ?? '';
    const d4 = titleAnchor.attr('data-id4') ?? '';
    const noticeNo = d1 || $(tds[0]).text().trim();
    const typeText = $(tds[1]).text().trim();
    const title = cleanTitle(titleAnchor.text() || $(tds[2]).text());
    const region = $(tds[3]).text().trim();
    const postedAt = normalizeDate($(tds[5]).text());
    const applyEnd = normalizeDate($(tds[6]).text());
    const status = $(tds[7]).text().trim();

    if (!title || !noticeNo) return;

    const detailUrl =
      d1 && d2 && d3 && d4
        ? buildDetailUrl(mi, d1, d2, d3, d4)
        : buildListUrl(mi);

    rows.push({
      noticeNo,
      typeText,
      title,
      region,
      postedAt,
      applyEnd,
      status,
      detailUrl,
    });
  });

  return rows;
}

export interface ScrapeOptions {
  housingType?: HousingType;
  region?: string;
}

// 한 메뉴(mi)의 공고 목록을 페이지 순회하며 수집한다.
async function fetchMenuRows(
  mi: string,
  headers: Record<string, string>,
): Promise<RawRow[]> {
  const seen = new Map<string, RawRow>();
  let lastFirstNo = '';
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    let pageRows: RawRow[] = [];
    try {
      const res = await fetch(buildListUrl(mi, page), {
        method: 'GET',
        headers,
        cache: 'no-store',
      });
      if (!res.ok) {
        console.warn('[scrapeLH] mi', mi, 'page', page, 'non-200:', res.status);
        break;
      }
      const html = await res.text();
      if (html.includes('eGovFrame 템플릿') && html.includes('잘못된 경로')) {
        console.warn('[scrapeLH] error template (anti-bot block) mi', mi, 'page', page);
        break;
      }
      pageRows = parseList(html, mi);
    } catch (err: unknown) {
      console.error('[scrapeLH] mi', mi, 'page', page, 'fetch failed:', err);
      break;
    }

    if (pageRows.length === 0) break;

    // LH returns the last page repeatedly when paging past the end.
    // Detect by comparing the first row number across pages.
    const firstNo = pageRows[0]?.noticeNo ?? '';
    if (page > 1 && firstNo === lastFirstNo) break;
    lastFirstNo = firstNo;

    for (const r of pageRows) {
      if (!seen.has(r.noticeNo)) seen.set(r.noticeNo, r);
    }

    // Last page is shorter than page size — no more data after.
    if (pageRows.length < PAGE_SIZE) break;
  }
  return [...seen.values()];
}

interface LhDetail {
  priceMin?: number; // 만원
  priceMax?: number; // 만원
  units?: number;
  address?: string;
  areaMin?: number; // 전용면적 ㎡
  areaMax?: number;
  applyStart?: string; // 접수 시작일 YYYY-MM-DD
  applyPeriodText?: string; // LH 표기 그대로의 접수기간(시각 포함) — 캘린더 설명용
}

// LH 상세페이지 파싱: 주택형 안내 표의 '전용면적(㎡)'·'평균분양가격(원)'·'금회공급세대수',
// 그리고 공급위치(주소). 청약홈 API에 없는 정보라 여기서만 파싱한다.
// (전용면적 표는 임대·분양 상세 모두에 있고, 분양가는 분양 상세에만 있다.)
function parseLhDetail(html: string): LhDetail {
  const $ = cheerio.load(html);
  const out: LhDetail = {};

  $('table').each((_, tbl) => {
    if (out.areaMin !== undefined) return; // 첫 주택형 안내 표만
    const trs = $(tbl).find('tr');
    if (trs.length < 2) return;
    const header = $(trs[0]).find('th,td').map((__, c) => $(c).text().replace(/\s+/g, '')).get();
    const areaIdx = header.findIndex((t) => t.includes('전용면적'));
    if (areaIdx < 0) return; // 주택형 안내 표가 아님
    const priceIdx = header.findIndex((t) => t.includes('평균분양가격') || t.includes('분양가격'));
    const unitIdx = header.findIndex((t) => t.includes('금회공급세대수'));
    const prices: number[] = [];
    const sizes: number[] = [];
    let units = 0;
    trs.slice(1).each((__, tr) => {
      const cells = $(tr).find('th,td');
      if (cells.length <= areaIdx) return;
      const area = Number.parseFloat($(cells[areaIdx]).text().replace(/[^0-9.]/g, ''));
      if (Number.isFinite(area) && area > 10 && area < 300) sizes.push(area);
      if (priceIdx >= 0 && cells.length > priceIdx) {
        const won = Number.parseInt($(cells[priceIdx]).text().replace(/[^0-9]/g, ''), 10);
        if (Number.isFinite(won) && won > 0) prices.push(won);
      }
      if (unitIdx >= 0 && cells.length > unitIdx) {
        const u = Number.parseInt($(cells[unitIdx]).text().replace(/[^0-9]/g, ''), 10);
        if (Number.isFinite(u)) units += u;
      }
    });
    if (sizes.length > 0) { out.areaMin = Math.min(...sizes); out.areaMax = Math.max(...sizes); }
    if (prices.length > 0) {
      out.priceMin = Math.round(Math.min(...prices) / 10000); // 원 → 만원
      out.priceMax = Math.round(Math.max(...prices) / 10000);
    }
    if (units > 0) out.units = units;
  });

  // 주소: 지도 스크립트 변수 lctAraAdr_0(도로명, 가장 정확) 우선, 없으면 '소재지' li.
  const jsAddr = html.match(/lctAraAdr_0\s*=\s*"([^"]+)"/)?.[1]?.trim();
  const jsDtl = html.match(/lctAraDtlAdr_0\s*=\s*"([^"]*)"/)?.[1]?.trim();
  if (jsAddr) {
    out.address = jsDtl ? `${jsAddr} ${jsDtl}` : jsAddr;
  } else {
    const li = html.match(/소재지\s*:\s*([^<]+)</)?.[1]?.replace(/\s+/g, ' ').trim();
    if (li && li.length <= 120) out.address = li;
  }

  // 신청(접수) 시작일: 목록에는 마감일만 있고 상세 '공급일정'에만 있다.
  // 공급일정 섹션은 두 가지 형태로 나온다.
  //  (A) 임대 표준 — <li>접수기간 : <label id="sta_acpDt">2026.10.12 ~ 2026.10.13</label></li>
  //  (B) 분양·잔여세대 — sta_acpDt 가 없고 '구분/신청일시/신청방법' 표로 나온다.
  //      순위·자격별로 행이 여러 개라 가장 이른 시작일을 쓴다.
  // 수시모집(전세임대)·매입임대처럼 LH가 어느 쪽에도 안 채운 공고는 미설정.
  //  (C) 매입임대 등 — sta_acpDt 라벨이 원본 HTML 에서는 비어 있고 JS 가 채운다.
  //      $('#sta_acpDt').text(sbscAcpStDt + ...) 형태라 그 변수를 직접 읽는다.
  //      (스크래퍼는 JS 를 실행하지 않으므로 라벨만 보면 값이 없다고 오판한다.)
  //  (D) 분양·잔여세대 표 / 인라인 JSON.
  const schedule =
    scheduleFromLabel($) ??
    scheduleFromJsVars(html) ??
    scheduleFromTable($) ??
    scheduleFromJson(html);
  out.applyStart = schedule?.start;
  out.applyPeriodText = schedule?.text;

  return out;
}

// 접수 시작일 + LH 표기 원문(시각 포함). 원문은 캘린더 일정 설명에 쓴다.
interface ScheduleHit {
  start: string;
  text?: string;
}

// (A) 임대 표준 — <li>접수기간 : <label id="sta_acpDt">2026.10.12 ~ 2026.10.13</label></li>
function scheduleFromLabel($: cheerio.CheerioAPI): ScheduleHit | undefined {
  const raw = $('#sta_acpDt').text().replace(/\s+/g, ' ').trim();
  const start = firstDate(raw);
  return start ? { start, text: raw } : undefined;
}

// (B) 매입임대 등 — 라벨이 원본 HTML 에서는 비어 있고 JS 가 채운다.
//     $('#sta_acpDt').text(sbscAcpStDt + " " + sbscAcpStHm + " ~ " + ...) 형태라
//     그 변수를 직접 읽는다. 스크래퍼는 JS 를 실행하지 않아 라벨만 보면 오판한다.
function scheduleFromJsVars(html: string): ScheduleHit | undefined {
  // 정규식 리터럴로 둔다 — 템플릿 리터럴 안에서는 \s 가 유효한 이스케이프가 아니라
  // 그냥 s 로 붕괴해 패턴이 조용히 깨진다(new RegExp(`var\s+...`) → /vars+.../).
  const v = (re: RegExp): string => html.match(re)?.[1]?.trim() ?? '';
  const stDt = v(/var\s+sbscAcpStDt\s*=\s*["']([^"']*)["']/);
  const start = firstDate(stDt);
  if (!start) return undefined;
  const stHm = v(/var\s+sbscAcpStHm\s*=\s*["']([^"']*)["']/);
  const clsgDt = v(/var\s+sbscAcpClsgDt\s*=\s*["']([^"']*)["']/);
  const clsgHm = v(/var\s+sbscAcpClsgHm\s*=\s*["']([^"']*)["']/);
  const left = [stDt, stHm].filter(Boolean).join(' ');
  const right = [clsgDt, clsgHm].filter(Boolean).join(' ');
  return { start, text: right ? `${left} ~ ${right}` : left };
}

// (C) 분양·잔여세대 — '구분/신청일시/신청방법' 표.
//     순위·자격별로 행이 여러 개라 가장 이른 시작일을 쓴다.
function scheduleFromTable($: cheerio.CheerioAPI): ScheduleHit | undefined {
  const hits: ScheduleHit[] = [];
  $('table').each((_, tbl) => {
    const headers = $(tbl)
      .find('thead th')
      .map((__, th) => $(th).text().replace(/\s+/g, ''))
      .get();
    const idx = headers.findIndex((h) => h.includes('신청일시'));
    if (idx < 0) return;
    $(tbl)
      .find('tbody tr')
      .each((__, tr) => {
        const cells = $(tr).find('td');
        if (cells.length <= idx) return;
        const raw = $(cells[idx]).text().replace(/\s+/g, ' ').trim();
        const start = firstDate(raw);
        if (start) hits.push({ start, text: raw });
      });
  });
  if (hits.length === 0) return undefined;
  return hits.sort((a, b) => a.start.localeCompare(b.start))[0];
}

// (D)(E) goSbsc() 인라인 JSON.
//  - acpStDttm(매입임대 공급목록): 자바 Date 포맷 "Sep 28, 2026 10:00:00 AM"
//  - ustAcpStDttm(수시모집 전세임대 등): "2026-03-24 10:00"
function scheduleFromJson(html: string): ScheduleHit | undefined {
  const hits: ScheduleHit[] = [];
  for (const m of html.matchAll(/"acpStDttm"\s*:\s*"([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/g)) {
    const mon = MONTHS[m[1]];
    if (mon) hits.push({ start: `${m[3]}-${mon}-${m[2].padStart(2, '0')}` });
  }
  const ustSt = [...html.matchAll(/"ustAcpStDttm"\s*:\s*"([^"]+)"/g)][0]?.[1];
  const ustEnd = [...html.matchAll(/"ustAcpClsgDttm"\s*:\s*"([^"]+)"/g)][0]?.[1];
  if (ustSt) {
    const start = firstDate(ustSt);
    if (start) hits.push({ start, text: ustEnd ? `${ustSt} ~ ${ustEnd}` : ustSt });
  }
  if (hits.length === 0) return undefined;
  return hits.sort((a, b) => a.start.localeCompare(b.start))[0];
}

const MONTHS: Record<string, string> = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12',
};



// LH 항목을 상세페이지에서 전용면적·세대수·주소(+분양이면 금액)로 보강.
// 임대·분양 모두 대상(임대는 분양가만 없음). 증분 보강 파이프라인에서 호출.
export async function enrichLhItems(items: Announcement[]): Promise<Announcement[]> {
  const targets = items.filter((a) => a.source === 'LH');
  if (targets.length === 0) return items;

  const enriched = new Map<string, Announcement>();
  await mapLimit(targets, 4, async (a) => {
    try {
      const res = await fetch(a.detailUrl, { headers: LH_HEADERS, cache: 'no-store' });
      if (!res.ok) return;
      const d = parseLhDetail(await res.text());
      const raw: Record<string, unknown> = { ...(a.raw ?? {}) };
      if (d.priceMin !== undefined) { raw.priceMin = d.priceMin; raw.priceMax = d.priceMax; }
      if (d.areaMin !== undefined) { raw.areaMin = d.areaMin; raw.areaMax = d.areaMax; }
      if (d.units !== undefined) raw.units = d.units;
      if (d.address) raw.address = d.address;
      // 상세를 실제로 읽었으므로 일정 조회는 완료 표시 — 접수기간이 비어 있는
      // 공고(수시모집 등)를 매번 다시 받지 않도록 한다. 파서 버전으로 남겨
      // 파서가 개선되면(버전 상승) 자동으로 한 번 더 읽는다.
      raw.scheduleTried = LH_SCHEDULE_PARSER_VERSION;
      if (d.applyPeriodText) raw.applyPeriod = d.applyPeriodText;
      enriched.set(a.id, { ...a, applyStart: d.applyStart ?? a.applyStart, raw });
    } catch {
      /* 상세 파싱 실패 시 금액/주소 없이 표시 */
    }
  });
  return items.map((a) => enriched.get(a.id) ?? a);
}

export async function scrapeLH(_opts: ScrapeOptions = {}): Promise<Announcement[]> {
  const now = new Date().toISOString();

  // 임대(1026) + 분양(1027) 메뉴를 모두 수집하고 noticeNo(panId) 기준으로 중복 제거.
  const byNoticeNo = new Map<string, RawRow>();
  for (const mi of LH_MENUS) {
    const menuRows = await fetchMenuRows(mi, LH_HEADERS);
    for (const r of menuRows) {
      if (isNonHousing(r.typeText, r.title)) continue;
      if (!byNoticeNo.has(r.noticeNo)) byNoticeNo.set(r.noticeNo, r);
    }
  }

  const rows = [...byNoticeNo.values()];

  const items = rows.map((r): Announcement => {
    const housingType = detectHousingType(r.typeText, r.title);
    const city = detectCity(`${r.title} ${r.region}`);
    const id = sha1(`LH:${r.noticeNo}`);
    return {
      id,
      source: 'LH',
      noticeNo: r.noticeNo,
      title: r.title,
      housingType,
      region: r.region,
      city,
      postedAt: r.postedAt,
      applyEnd: r.applyEnd || undefined,
      status: r.status || undefined,
      detailUrl: r.detailUrl,
      isPriority: false,
      isNew: false,
      fetchedAt: now,
    };
  });

  // 상세(금액·면적·주소) 보강은 지역 필터 후 증분으로 처리(refreshAnnouncements).
  return items;
}
