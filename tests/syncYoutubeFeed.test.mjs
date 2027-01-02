import test from 'node:test';
import assert from 'node:assert/strict';
import {
  YOUTUBE_CHANNEL_ID,
  YOUTUBE_UPLOADS_PLAYLIST_ID,
  YOUTUBE_RSS_URL,
  YOUTUBE_PLAYLIST_RSS_URL,
  YOUTUBE_USER_AGENT,
  DEFAULT_RETRY_DELAYS_MS,
  fetchFeedWithRetry,
  fetchYoutubeRssWithFallback,
  parseYoutubeRssEntries,
  mergeRssIntoYoutubeVideos,
  mergeManualVideoIntoYoutubeVideos
} from '../src/syncYoutubeFeed.js';

const SAMPLE_RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <yt:videoId>DXW0CX2i8c0</yt:videoId>
    <title>徐脈で閾値が急上昇！？Micra回収の鍵【EP33｜5分で診る！最新・不整脈論文】</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=DXW0CX2i8c0"/>
    <published>2027-01-02T03:00:00+00:00</published>
    <media:group>
      <media:description>DOI: https://doi.org/10.1002/joa3.70567</media:description>
    </media:group>
  </entry>
</feed>`;

test('YouTube RSS constants use browser UA and UC->UU playlist fallback', () => {
  assert.equal(YOUTUBE_CHANNEL_ID, 'UCw3F1xjSDqcsarWVRef-5wQ');
  assert.equal(YOUTUBE_UPLOADS_PLAYLIST_ID, 'UUw3F1xjSDqcsarWVRef-5wQ');
  assert.equal(YOUTUBE_PLAYLIST_RSS_URL, 'https://www.youtube.com/feeds/videos.xml?playlist_id=UUw3F1xjSDqcsarWVRef-5wQ');
  assert.deepEqual(DEFAULT_RETRY_DELAYS_MS, [30_000, 60_000, 120_000]);
  assert.match(YOUTUBE_USER_AGENT, /^Mozilla\/5\.0/);
});

test('fetchFeedWithRetry retries on 503 and succeeds on 3rd attempt with 30s->60s backoff', async () => {
  const statuses = [503, 503, 200];
  let idx = 0;
  const delays = [];
  const logs = [];
  let seenUA = '';

  const mockFetch = async (_url, opts) => {
    seenUA = opts?.headers?.['User-Agent'] || '';
    const status = statuses[idx++];
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => SAMPLE_RSS_XML
    };
  };

  const xml = await fetchFeedWithRetry(YOUTUBE_RSS_URL, {
    label: 'channel_id',
    fetchFn: mockFetch,
    sleepFn: async (ms) => { delays.push(ms); },
    logFn: (msg) => { logs.push(msg); }
  });

  assert.equal(xml, SAMPLE_RSS_XML);
  assert.equal(idx, 3);
  assert.deepEqual(delays, [30_000, 60_000]);
  assert.equal(seenUA, YOUTUBE_USER_AGENT);
  assert.ok(logs.some(l => l.includes('attempt 1/4: HTTP 503')));
  assert.ok(logs.some(l => l.includes('attempt 3/4: HTTP 200')));
});

test('fetchFeedWithRetry retries on 429 and network errors', async () => {
  let attempt = 0;
  const delays = [];

  const mockFetch = async () => {
    attempt++;
    if (attempt === 1) throw new Error('ECONNRESET');
    if (attempt === 2) return { ok: false, status: 429, text: async () => '' };
    return { ok: true, status: 200, text: async () => SAMPLE_RSS_XML };
  };

  const xml = await fetchFeedWithRetry(YOUTUBE_RSS_URL, {
    label: 'channel_id',
    fetchFn: mockFetch,
    sleepFn: async (ms) => { delays.push(ms); },
    logFn: () => {}
  });

  assert.equal(xml, SAMPLE_RSS_XML);
  assert.equal(attempt, 3);
  assert.deepEqual(delays, [30_000, 60_000]);
});

test('fetchYoutubeRssWithFallback falls back to playlist_id (UU) when channel_id fails all 4 attempts and parses identically', async () => {
  const calledUrls = [];
  const delays = [];
  const logs = [];

  const mockFetch = async (url) => {
    calledUrls.push(url);
    if (url === YOUTUBE_RSS_URL) {
      return { ok: false, status: 503, text: async () => 'Service Unavailable' };
    }
    if (url === YOUTUBE_PLAYLIST_RSS_URL) {
      return { ok: true, status: 200, text: async () => SAMPLE_RSS_XML };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await fetchYoutubeRssWithFallback({
    fetchFn: mockFetch,
    sleepFn: async (ms) => { delays.push(ms); },
    logFn: (msg) => { logs.push(msg); }
  });

  assert.equal(result.source, 'playlist_id');
  assert.equal(result.url, YOUTUBE_PLAYLIST_RSS_URL);
  assert.equal(calledUrls.filter(u => u === YOUTUBE_RSS_URL).length, 4);
  assert.equal(calledUrls.filter(u => u === YOUTUBE_PLAYLIST_RSS_URL).length, 1);
  assert.deepEqual(delays, [30_000, 60_000, 120_000]);
  assert.ok(logs.some(l => l.includes('playlist_id 代替フィード')));

  // パース・マージ結果が既存形式と同一であることを確認
  const entries = parseYoutubeRssEntries(result.xml);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].videoId, 'DXW0CX2i8c0');
  assert.equal(entries[0].doi, '10.1002/joa3.70567');

  const merged = mergeRssIntoYoutubeVideos({ updatedAt: '2026-12-31', videos: {} }, entries, []);
  assert.deepEqual(merged.data.videos['10.1002/joa3.70567'], {
    url: 'https://youtu.be/DXW0CX2i8c0',
    title: '徐脈で閾値が急上昇！？Micra回収の鍵'
  });
});

test('fetchYoutubeRssWithFallback throws when both channel_id and playlist_id fail all 4 attempts', async () => {
  const calledUrls = [];
  const delays = [];

  const mockFetch = async (url) => {
    calledUrls.push(url);
    return { ok: false, status: 503, text: async () => 'Service Unavailable' };
  };

  await assert.rejects(
    () => fetchYoutubeRssWithFallback({
      fetchFn: mockFetch,
      sleepFn: async (ms) => { delays.push(ms); },
      logFn: () => {}
    }),
    /YouTube RSS fetch failed on both feeds/
  );

  assert.equal(calledUrls.filter(u => u === YOUTUBE_RSS_URL).length, 4);
  assert.equal(calledUrls.filter(u => u === YOUTUBE_PLAYLIST_RSS_URL).length, 4);
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 30_000, 60_000, 120_000]);
});

test('mergeManualVideoIntoYoutubeVideos adds new video without breaking existing keys and prevents duplicate video_id', () => {
  const existingData = {
    updatedAt: '2027-01-01',
    videos: {
      '43192690': {
        url: 'https://youtu.be/a-NvhKbt-bI',
        title: '既存動画テスト'
      }
    }
  };
  const papers = [
    { pmid: '43999999', doi: '10.1002/joa3.70567', titleJa: 'Micra論文タイトル' }
  ];

  // 新規手動登録（DOIからPMIDも自動解決して両キー登録）
  const first = mergeManualVideoIntoYoutubeVideos(
    existingData,
    {
      videoId: 'https://youtu.be/DXW0CX2i8c0',
      doiOrPmid: '10.1002/joa3.70567',
      title: 'Micra回収の鍵【EP33｜5分で診る！最新・不整脈論文】'
    },
    papers
  );

  assert.equal(first.skippedDuplicate, false);
  assert.equal(first.addedCount, 2);
  assert.deepEqual(first.data.videos['43192690'], existingData.videos['43192690']);
  assert.deepEqual(first.data.videos['10.1002/joa3.70567'], {
    url: 'https://youtu.be/DXW0CX2i8c0',
    title: 'Micra回収の鍵'
  });
  assert.deepEqual(first.data.videos['43999999'], {
    url: 'https://youtu.be/DXW0CX2i8c0',
    title: 'Micra回収の鍵'
  });

  // 同じ video_id を再指定しても重複追加されないこと
  const second = mergeManualVideoIntoYoutubeVideos(
    first.data,
    {
      videoId: 'DXW0CX2i8c0',
      doiOrPmid: '10.1002/other.99999',
      title: '別タイトル'
    },
    papers
  );

  assert.equal(second.skippedDuplicate, true);
  assert.equal(second.addedCount, 0);
  assert.equal(second.data.videos['10.1002/other.99999'], undefined);
  assert.equal(Object.keys(second.data.videos).length, 3);
});
