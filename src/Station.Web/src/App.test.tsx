import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, vi } from 'vitest'
import { App } from './App'
import { SessionProvider } from './state/session'

const realtime = vi.hoisted(() => ({ snapshot: null as null | { version: number; roomId: string; queue: unknown[]; playback?: unknown }, lastUrl: '', invokeArgs: [] as unknown[] }))
vi.mock('@microsoft/signalr', () => ({
  HubConnectionState: { Disconnected: 'Disconnected' }, LogLevel: { Warning: 3 },
  HubConnectionBuilder: class { withUrl(url: string) { realtime.lastUrl = url; return this } withAutomaticReconnect() { return this } configureLogging() { return this } build() { return { state: 'Connected', on: vi.fn(), off: vi.fn(), onreconnecting: vi.fn(), onreconnected: vi.fn(), onclose: vi.fn(), start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined), invoke: vi.fn().mockImplementation(async (...args: unknown[]) => { realtime.invokeArgs = args; return { version: realtime.snapshot?.version ?? 0, snapshot: realtime.snapshot, events: [] } }) } } },
}))

const validSession = { roomId: 'room-1', roomName: '客厅 KTV', guestId: 'guest-1', nickname: '小明', role: 'Guest' as const, token: 'short-lived-token', expiresAt: '2099-01-01T00:00:00Z' }
function renderApp(path: string) { return render(<MemoryRouter initialEntries={[path]}><SessionProvider><App /></SessionProvider></MemoryRouter>) }

describe('mobile application shell', () => {
  beforeEach(() => { sessionStorage.clear(); realtime.snapshot = { version: 0, roomId: 'room-1', queue: [] }; realtime.lastUrl = ''; realtime.invokeArgs = []; vi.restoreAllMocks(); vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } })) })
  it('renders join route', () => { renderApp('/join'); expect(screen.getByRole('heading', { name: 'AI-KTV Station' })).toBeInTheDocument(); expect(screen.getByRole('button', { name: '加入房间' })).toBeInTheDocument() })
  it('opens the desktop route by ensuring a local host room and persists the host session', async () => {
    vi.mocked(fetch).mockImplementation(async url => String(url) === '/api/manage/room/ensure'
      ? new Response(JSON.stringify({ room: { id: 'room-1', joinCode: 'KTV826', maxQueuedSongsPerGuest: 100 }, host: { token: 'host-token', roomId: 'room-1', guestId: 'host-1', nickname: '主持人', role: 'Host', expiresAt: '2099-01-01T00:00:00Z' }, joinUrl: 'http://192.168.1.20:5090/join?code=KTV826' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      : new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    renderApp('/desk')
    expect((await screen.findAllByText(/KTV826/)).length).toBeGreaterThan(0)
    expect(screen.getByText(/房间已开启/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '电脑点歌' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '歌星' })).toBeInTheDocument()
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === '/api/manage/room/ensure')).toHaveLength(1)
    expect(JSON.parse(sessionStorage.getItem('ai-ktv-station.room-session.v1') ?? '{}')).toMatchObject({ role: 'Host', token: 'host-token' })
  })
  it('uses the desktop artist search scope and loads the Demo artist cards', async () => {
    const song = { songId: 'song-1', title: '晴天', artists: '周杰伦', availability: 'Available' }
    vi.mocked(fetch).mockImplementation(async url => {
      const path = String(url)
      if (path === '/api/manage/room/ensure') return new Response(JSON.stringify({ room: { id: 'room-1', joinCode: 'KTV826', maxQueuedSongsPerGuest: 100 }, host: { token: 'host-token', roomId: 'room-1', guestId: 'host-1', nickname: '主持人', role: 'Host', expiresAt: '2099-01-01T00:00:00Z' }, joinUrl: 'http://192.168.1.20:5090/join?code=KTV826' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path.startsWith('/api/library/favorites')) return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path.startsWith('/api/catalog/artists')) return new Response(JSON.stringify([{ id: 'artist-1', name: '周杰伦', songCount: 7, imageUrl: '/avatars/zhou.jpg' }]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response(JSON.stringify({ items: [song], total: 1, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    renderApp('/desk')
    await screen.findByRole('heading', { name: '电脑点歌' })
    const input = screen.getByPlaceholderText('搜索歌名或歌手')
    fireEvent.change(input, { target: { value: '周杰伦' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索歌名和歌手' }))
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => !String(url).includes('field=') && String(url).includes('text=%E5%91%A8%E6%9D%B0%E4%BC%A6'))).toBe(true))
    fireEvent.click(screen.getByRole('tab', { name: '歌星' }))
    const artist = await screen.findByRole('button', { name: /周杰伦/ })
    fireEvent.error(artist.querySelector('img')!)
    expect(within(artist).getByText('周')).toBeInTheDocument()
    fireEvent.click(artist)
    expect(await screen.findByRole('button', { name: '返回歌手列表' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '返回歌手列表' }))
    expect(await screen.findByRole('button', { name: /周杰伦/ })).toBeInTheDocument()
  })

  it('uses previous and next paging and keeps desktop favorites separate from guest favorites', async () => {
    const first = { songId: 'song-1', title: '第一页', artists: '歌手甲', availability: 'Available' }
    const second = { songId: 'song-2', title: '第二页', artists: '歌手乙', availability: 'Available' }
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = String(url)
      if (path === '/api/manage/room/ensure') return Response.json({ room: { id: 'room-1', joinCode: 'KTV826', maxQueuedSongsPerGuest: 100 }, host: { token: 'host-token', roomId: 'room-1', guestId: 'host-1', nickname: '主持人', role: 'Host', expiresAt: '2099-01-01T00:00:00Z' } })
      if (path === '/api/manage/library/favorites' && (!init?.method || init.method === 'GET')) return Response.json([])
      if (path === '/api/manage/library/favorites/song-1' && init?.method === 'PUT') return Response.json({ favorite: true })
      if (path.startsWith('/api/catalog/search')) {
        const requestedPage = new URL(path, 'http://station').searchParams.get('page')
        return Response.json({ items: [requestedPage === '2' ? second : first], total: 21, page: Number(requestedPage), pageSize: 20 })
      }
      return Response.json({ items: [], total: 0, page: 1, pageSize: 20 })
    })
    renderApp('/desk')
    await screen.findByRole('heading', { name: '电脑点歌' })
    fireEvent.click(screen.getByRole('tab', { name: '歌曲' }))
    fireEvent.change(screen.getByPlaceholderText('搜索歌名或歌手'), { target: { value: '测试' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索歌名和歌手' }))
    await screen.findByText('第一页')
    fireEvent.click(screen.getByRole('button', { name: '收藏 第一页' }))
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url) === '/api/manage/library/favorites/song-1' && init?.method === 'PUT')).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    await screen.findByText('第二页')
    expect(screen.queryByText('第一页')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '上一页' }))
    expect(await screen.findByText('第一页')).toBeInTheDocument()
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === '/api/library/favorites')).toBe(false)
  })
  it('keeps the desktop artist visual tree bounded with 24-card pages', async () => {
    const artists = Array.from({ length: 25 }, (_, index) => ({ id: `artist-${index}`, name: `歌手 ${String(index + 1).padStart(2, '0')}`, songCount: 1 }))
    vi.mocked(fetch).mockImplementation(async url => {
      const path = String(url)
      if (path === '/api/manage/room/ensure') return new Response(JSON.stringify({ room: { id: 'room-1', joinCode: 'KTV826', maxQueuedSongsPerGuest: 100 }, host: { token: 'host-token', roomId: 'room-1', guestId: 'host-1', nickname: '主持人', role: 'Host', expiresAt: '2099-01-01T00:00:00Z' }, joinUrl: 'http://192.168.1.20:5090/join?code=KTV826' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path.startsWith('/api/catalog/artists')) return new Response(JSON.stringify(artists), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path.startsWith('/api/library/favorites')) return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    renderApp('/desk')
    await screen.findByRole('heading', { name: '电脑点歌' })
    fireEvent.click(screen.getByRole('tab', { name: '歌星' }))
    await screen.findByRole('button', { name: /歌手 01/ })
    expect(document.querySelectorAll('.ktv-artist')).toHaveLength(24)
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    const lastArtist = await screen.findByRole('button', { name: /歌手 25/ })
    expect(document.querySelectorAll('.ktv-artist')).toHaveLength(1)
    fireEvent.click(lastArtist)
    fireEvent.click(await screen.findByRole('button', { name: '返回歌手列表' }))
    expect(await screen.findByRole('button', { name: /歌手 25/ })).toBeInTheDocument()
    expect(screen.getByText('热门歌手 2 / 2')).toBeInTheDocument()
  })
  it('keeps desktop navigation responsive and submits the visible song request button', async () => {
    const song = { songId: 'song-1', title: '夜曲', artists: '周杰伦', availability: 'Available' }
    const queued = { id: 'item-1', ...song, requestedByGuestId: 'host-1', requestedByNickname: '主持人', position: 1, status: 'Waiting' }
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = String(url)
      if (path === '/api/manage/room/ensure') return new Response(JSON.stringify({ room: { id: 'room-1', joinCode: 'KTV826', maxQueuedSongsPerGuest: 100 }, host: { token: 'host-token', roomId: 'room-1', guestId: 'host-1', nickname: '主持人', role: 'Host', expiresAt: '2099-01-01T00:00:00Z' }, joinUrl: 'http://192.168.1.20:5090/join?code=KTV826' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path === '/api/playback') return new Response(JSON.stringify({ state: 'Idle', volume: 80, tracks: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path === '/api/manage/catalog/stats') return new Response(JSON.stringify({ songCount: 12345, artistCount: 678, mediaCount: 12345, probedCount: 12000, failedCount: 3 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path.startsWith('/api/library/favorites')) return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path.startsWith('/api/catalog/search')) return new Response(JSON.stringify({ items: [song], total: 1, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path === '/api/queue' && init?.method === 'POST') return new Response(JSON.stringify(queued), { status: 201, headers: { 'Content-Type': 'application/json' } })
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
     })
     renderApp('/desk')
     await screen.findByRole('heading', { name: '电脑点歌' })
     fireEvent.click(screen.getByRole('tab', { name: '歌曲' }))
     fireEvent.change(screen.getByPlaceholderText('搜索歌名或歌手'), { target: { value: '夜曲' } })
     fireEvent.click(screen.getByRole('button', { name: '搜索歌名和歌手' }))
     await screen.findByText('夜曲')
    fireEvent.click(screen.getByRole('button', { name: '点歌' }))
    expect(await screen.findByRole('status')).toHaveTextContent('已点播《夜曲》')
    expect(screen.getByRole('button', { name: '已点' })).toHaveClass('queued')
      fireEvent.click(screen.getByRole('button', { name: '曲库管理' }))
      expect(await screen.findByRole('heading', { name: '导入或更新曲库', level: 2 })).toBeInTheDocument()
      expect(screen.queryByRole('textbox', { name: '媒体挂载路径' })).not.toBeInTheDocument()
      expect(await screen.findByText('12345')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: '索引文件路径' }), { target: { value: 'fixture.jsonl' } })
    fireEvent.click(screen.getByRole('button', { name: '导入并重建索引' }))
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url) === '/api/manage/catalog/import' && JSON.parse(String(init?.body)).indexPath === 'fixture.jsonl' && !Object.hasOwn(JSON.parse(String(init?.body)), 'mountRoot'))).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: '检查新歌曲' }))
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url) === '/api/manage/catalog/scan' && String(init?.body) === '{}')).toBe(true))
    expect(screen.getByRole('button', { name: '曲库管理' })).toHaveClass('active')
    fireEvent.click(screen.getByRole('button', { name: '设置与诊断' }))
     expect(await screen.findByRole('heading', { name: '设置与诊断', level: 2 })).toBeInTheDocument()
     fireEvent.click(screen.getByRole('button', { name: '房间与二维码' }))
     expect(await screen.findByRole('heading', { name: '扫码加入今晚的歌局' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '正在播放' }))
    expect(await screen.findByRole('heading', { name: '暂无歌曲' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '点歌队列' }))
    expect(await screen.findByRole('heading', { name: '点歌队列', level: 2 })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '电脑点歌' }))
    expect(screen.getByRole('button', { name: '电脑点歌' })).toHaveClass('active')
    expect(screen.getByRole('heading', { name: '电脑点歌' })).toBeInTheDocument()
    expect(vi.mocked(fetch).mock.calls.some(([url, request]) => String(url) === '/api/queue' && request?.method === 'POST')).toBe(true)
  })
  it('shows realtime desktop queue state and sends playback controls', async () => {
    realtime.snapshot = { version: 3, roomId: 'room-1', queue: [
      { id: 'item-playing', songId: 'song-playing', title: '海阔天空', artists: 'Beyond', requestedByGuestId: 'host-1', requestedByNickname: '主持人', position: 1, status: 'Playing', requestedAt: '2099-01-01T00:00:00Z' },
      { id: 'item-waiting', songId: 'song-waiting', title: '晴天', artists: '周杰伦', requestedByGuestId: 'host-1', requestedByNickname: '主持人', position: 2, status: 'Waiting', requestedAt: '2099-01-01T00:00:00Z' },
    ], playback: { playbackId: 'playback-1', state: 'Playing', position: '65', duration: '300' } }
    vi.mocked(fetch).mockImplementation(async url => {
      const path = String(url)
      if (path === '/api/manage/room/ensure') return new Response(JSON.stringify({ room: { id: 'room-1', joinCode: 'KTV826', maxQueuedSongsPerGuest: 100 }, host: { token: 'host-token', roomId: 'room-1', guestId: 'host-1', nickname: '主持人', role: 'Host', expiresAt: '2099-01-01T00:00:00Z' }, joinUrl: 'http://192.168.1.20:5090/join?code=KTV826' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path === '/api/manage/library/favorites') return Response.json([])
      if (path.startsWith('/api/library/history')) return Response.json({ items: [{ id: 'history-1', songId: 'song-old', title: '已唱歌曲', artists: '歌手丙', outcome: 'Completed', startedAt: '2099-01-01T00:00:00Z' }], total: 1, page: 1, pageSize: 30 })
      if (path === '/api/playback/pause') return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
     })
     renderApp('/desk')
     await screen.findByRole('heading', { name: '电脑点歌' })
     fireEvent.click(screen.getByRole('button', { name: '点歌队列' }))
     expect(screen.getByText('晴天')).toBeInTheDocument()
     expect(screen.queryByText('已唱歌曲')).not.toBeInTheDocument()
     fireEvent.click(await screen.findByRole('tab', { name: /已唱 1/ }))
     expect(await screen.findByText('已唱歌曲')).toBeInTheDocument()
     expect(screen.getByRole('heading', { name: '已唱列表' })).toBeInTheDocument()
     fireEvent.click(screen.getByRole('tab', { name: /待唱 1/ }))
     expect(screen.getByRole('button', { name: '移除 晴天' })).toBeInTheDocument()
     expect(screen.getByRole('button', { name: '清空队列' })).toBeInTheDocument()
     fireEvent.click(screen.getByRole('button', { name: '正在播放' }))
     expect(await screen.findByText('海阔天空')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '暂停' }))
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url) === '/api/playback/pause' && init?.method === 'POST')).toBe(true))
  })
  it('offers room recovery when the host token expires', async () => {
    let ensureCalls = 0
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = String(url)
      if (path === '/api/manage/room/ensure') { ensureCalls++; const expiresAt = new Date(Date.now() + 60_000).toISOString(); return Response.json({ room: { id: 'room-1', joinCode: 'KTV826', maxQueuedSongsPerGuest: 100 }, host: { token: ensureCalls === 1 ? 'expired-host-token' : 'refreshed-host-token', roomId: 'room-1', guestId: 'host-1', nickname: '主持人', role: 'Host', expiresAt }, joinUrl: 'http://192.168.1.20:5090/join?code=KTV826' }) }
      if (path === '/api/playback/play' && init?.method === 'POST') return Response.json({ title: 'The room token expired.', code: 'auth.token_expired' }, { status: 401 })
      if (path === '/api/playback') return Response.json({ state: 'Idle', volume: 80, tracks: [] })
      return Response.json([])
    })
    renderApp('/desk')
    await screen.findByRole('heading', { name: '电脑点歌' })
    fireEvent.click(screen.getByRole('button', { name: '正在播放' }))
    fireEvent.click(await screen.findByRole('button', { name: '播放' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('房间连接已超时')
    fireEvent.click(screen.getByRole('button', { name: '重新连接房间' }))
    expect(await screen.findByRole('status')).toHaveTextContent('房间连接已恢复')
    expect(JSON.parse(sessionStorage.getItem('ai-ktv-station.room-session.v1') ?? '{}')).toMatchObject({ token: 'refreshed-host-token' })
  })
  it('shows artwork and icon controls, cycles audio directly and hides historical failures during playback', async () => {
    realtime.snapshot = { version: 3, roomId: 'room-1', queue: [
      { id: 'item-playing', songId: 'song-playing', title: '海阔天空', artists: 'Beyond', requestedByGuestId: 'host-1', requestedByNickname: '主持人', position: 1, status: 'Playing', requestedAt: '2099-01-01T00:00:00Z' },
    ] }
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = String(url)
      if (path.endsWith('/artwork')) return Response.json({ imageUrl: '/test-artist.png' })
      if (path.startsWith('/api/manage/playback/failures')) return Response.json([{ id: 'old', diagnosticSummary: '旧的超时错误', occurredAt: '2000-01-01' }])
      if (path === '/api/manage/room/ensure') return new Response(JSON.stringify({ room: { id: 'room-1', joinCode: 'KTV826', maxQueuedSongsPerGuest: 100 }, host: { token: 'host-token', roomId: 'room-1', guestId: 'host-1', nickname: '主持人', role: 'Host', expiresAt: '2099-01-01T00:00:00Z' }, joinUrl: 'http://192.168.1.20:5090/join?code=KTV826' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path.startsWith('/api/library/favorites')) return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path === '/api/playback') return new Response(JSON.stringify({ state: 'Playing', volume: 62, position: '00:01:05', duration: '00:05:00', audioTrackId: 1, subtitleTrackId: 3, tracks: [{ streamId: 1, type: 'Audio', title: '原唱' }, { streamId: 2, type: 'Audio', title: '伴奏' }, { streamId: 3, type: 'Subtitle', language: '中文' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path === '/api/playback/volume' || path === '/api/playback/seek' || path === '/api/playback/audio' || path === '/api/playback/subtitle') return new Response(JSON.stringify({ state: 'Playing', volume: 62, position: '00:01:30', duration: '00:05:00', audioTrackId: 2, subtitleTrackId: null, tracks: [{ streamId: 1, type: 'Audio', title: '原唱' }, { streamId: 2, type: 'Audio', title: '伴奏' }, { streamId: 3, type: 'Subtitle', language: '中文' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (init?.method === 'POST') return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
     })
     renderApp('/desk')
     await screen.findByRole('heading', { name: '电脑点歌' })
     fireEvent.click(screen.getByRole('button', { name: '正在播放' }))
     await waitFor(() => expect(screen.getByText('01:05')).toBeInTheDocument())
    expect(await screen.findByRole('img', { name: 'Beyond' })).toHaveAttribute('src', '/test-artist.png')
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/failures'))).toBe(true))
    expect(screen.queryByText('旧的超时错误')).not.toBeInTheDocument()
    fireEvent.error(screen.getByRole('img', { name: 'Beyond' }))
    expect(screen.queryByRole('img', { name: 'Beyond' })).not.toBeInTheDocument()
    expect(screen.getAllByRole('slider', { name: '播放进度' })).toHaveLength(1)
    expect(screen.queryByRole('slider', { name: '音量' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '音量' }))
    expect(screen.getByRole('slider', { name: '音量' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: '调整音量' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '音量' }))
    expect(screen.queryByRole('slider', { name: '音量' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '音量' }))
    fireEvent.change(screen.getByRole('slider', { name: '音量' }), { target: { value: '48' } })
    fireEvent.click(screen.getByRole('button', { name: '原唱伴奏' }))
    expect(screen.queryByRole('combobox', { name: '原唱伴奏' })).not.toBeInTheDocument()
    for (const name of ['暂停', '切歌', '重唱', '原唱伴奏', '音量']) expect(screen.getByRole('button', { name }).textContent).toBe('')
    await waitFor(() => {
      const calls = vi.mocked(fetch).mock.calls
      expect(calls.some(([url, init]) => String(url) === '/api/playback/volume' && init?.method === 'POST' && String(init.body).includes('48'))).toBe(true)
      expect(calls.some(([url, init]) => String(url) === '/api/playback/audio' && init?.method === 'POST' && String(init.body).includes('2'))).toBe(true)
    })
  })
  it('shows the recorded playback failure reason on the desktop player page', async () => {
    vi.mocked(fetch).mockImplementation(async url => {
      const path = String(url)
      if (path === '/api/manage/room/ensure') return new Response(JSON.stringify({ room: { id: 'room-1', joinCode: 'KTV826', maxQueuedSongsPerGuest: 100 }, host: { token: 'host-token', roomId: 'room-1', guestId: 'host-1', nickname: '主持人', role: 'Host', expiresAt: '2099-01-01T00:00:00Z' }, joinUrl: 'http://192.168.1.20:5090/join?code=KTV826' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path === '/api/library/favorites') return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path === '/api/playback') return new Response(JSON.stringify({ state: 'Failed', volume: 80, tracks: [], failure: { code: 'player.unexpected_end_file', publicMessage: '播放器在歌曲完成前结束了媒体（mpv 原因：stop）。' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (path.startsWith('/api/manage/playback/failures')) return new Response(JSON.stringify([{ id: 'failure-1', errorCode: 'player.unexpected_end_file', stage: 'Playback', isRetryable: false, diagnosticSummary: '播放器在歌曲完成前结束了媒体（mpv 原因：stop）。', occurredAt: '2099-01-01T00:00:00Z' }]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    renderApp('/desk')
    await screen.findByRole('heading', { name: '电脑点歌' })
    fireEvent.click(screen.getByRole('button', { name: '正在播放' }))
    const diagnostic = await screen.findByRole('alert')
    expect(diagnostic).toHaveTextContent('mpv 原因：stop')
    expect(diagnostic).toHaveTextContent('错误码：player.unexpected_end_file')
  })
  it('restores a valid session and renders the approved discovery shell', async () => { sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); expect(await screen.findByText('小明 · 访客 · 已连接')).toBeInTheDocument(); expect(screen.getByPlaceholderText('搜索歌名或歌手')).toBeInTheDocument(); expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument() })
  it('joins a room and persists the short-lived session', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ ...validSession, guestId: 'guest-1' }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    renderApp('/join?code=ktv826')
    expect(screen.getByLabelText('房间码')).toHaveValue('KTV826')
    fireEvent.click(screen.getByRole('button', { name: '加入房间' }))
    await screen.findByPlaceholderText('搜索歌名或歌手')
    expect(JSON.parse(sessionStorage.getItem('ai-ktv-station.room-session.v1') ?? '{}')).toMatchObject({ token: 'short-lived-token', nickname: '小明' })
    expect(fetch).toHaveBeenCalledWith('/api/rooms/join', expect.objectContaining({ method: 'POST' }))
  })
  it('clears the session when the guest exits', async () => { sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); fireEvent.click(screen.getByRole('button', { name: '退出' })); await waitFor(() => expect(sessionStorage.getItem('ai-ktv-station.room-session.v1')).toBeNull()) })
  it('waits for an explicit search-scope click and then sends selected filters', async () => {
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ items: [{ songId: 'song-1', title: '夜曲', artists: '周杰伦', language: '国语', quality: '4K', availability: 'Available' }], total: 1, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover')
    const input = screen.getByPlaceholderText('搜索歌名或歌手')
    fireEvent.change(input, { target: { value: 'yequ' } })
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('text=yequ'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '搜索歌名和歌手' }))
    fireEvent.click(screen.getByRole('button', { name: '按语种' }))
    fireEvent.click(screen.getByRole('button', { name: '国语' }))
    await screen.findByText('夜曲')
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('text=yequ') && !String(url).includes('field=') && String(url).includes(encodeURIComponent('国语')))).toBe(true), { timeout: 1500 })
  })
  it('shows catalog failure and retries', async () => {
    let searches = 0; vi.mocked(fetch).mockImplementation(async url => { const path = String(url); if (path.startsWith('/api/library/favorites')) return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } }); if (path === '/api/playback') return new Response(JSON.stringify({ state: 'Idle', volume: 80, tracks: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }); searches++; return searches === 1 ? new Response(JSON.stringify({ title: '曲库不可用', code: 'catalog.offline' }), { status: 503 }) : new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } }) })
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); expect(await screen.findByRole('alert')).toHaveTextContent('曲库不可用'); fireEvent.click(screen.getByRole('button', { name: '重试' })); expect(await screen.findByText('没有找到歌曲')).toBeInTheDocument()
  })
  it('navigates between catalog pages', async () => {
    vi.mocked(fetch).mockImplementation(async url => { const page = new URL(String(url), 'http://station').searchParams.get('page'); const item = page === '2' ? { songId: 'song-2', title: '第二首', artists: '歌手乙', availability: 'Available' } : { songId: 'song-1', title: '第一首', artists: '歌手甲', availability: 'Available' }; return new Response(JSON.stringify({ items: [item], total: 2, page: Number(page), pageSize: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } }) })
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); await screen.findByText('第一首'); fireEvent.click(screen.getByRole('button', { name: '下一页' })); await screen.findByText('第二首'); expect(screen.queryByText('第一首')).not.toBeInTheDocument()
  })
  it('requests a song and reports duplicate requests', async () => {
    const song = { songId: 'song-1', title: '夜曲', artists: '周杰伦', availability: 'Available' }
    let queue: unknown[] = []
    vi.mocked(fetch).mockImplementation(async (url, init) => { const path = String(url); if (path.startsWith('/api/catalog')) return new Response(JSON.stringify({ items: [song], total: 1, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } }); if (path === '/api/queue' && init?.method === 'POST') { const item = { id: 'item-1', ...song, requestedByGuestId: 'guest-1', requestedByNickname: '小明', status: 'Waiting' }; queue = [item]; return new Response(JSON.stringify(item), { status: 201, headers: { 'Content-Type': 'application/json' } }) } return new Response(JSON.stringify(queue), { status: 200, headers: { 'Content-Type': 'application/json' } }) })
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); await screen.findByText('夜曲'); fireEvent.click(screen.getByRole('button', { name: '点播 夜曲' })); expect(await screen.findByRole('status')).toHaveTextContent('已点播《夜曲》'); fireEvent.click(screen.getByRole('button', { name: '点播 夜曲' })); expect(await screen.findByRole('status')).toHaveTextContent('已经在你的队列中')
    fireEvent.click(screen.getByRole('link', { name: '已点' })); expect(await screen.findByText('夜曲')).toBeInTheDocument()
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })
  it('lists the room queue but only allows changes to my waiting songs', async () => {
    const items = [{ id: 'mine-1', songId: 'song-1', title: '我的歌', requestedByGuestId: 'guest-1', requestedByNickname: '小明', position: 1, status: 'Waiting', requestedAt: '2026-09-10T00:00:00Z' }, { id: 'other-1', songId: 'song-2', title: '别人的歌', requestedByGuestId: 'guest-2', requestedByNickname: '朋友', position: 2, status: 'Waiting', requestedAt: '2026-09-10T00:00:00Z' }]
    realtime.snapshot = { version: 5, roomId: 'room-1', queue: items }; vi.mocked(fetch).mockImplementation(async (_url, init) => init?.method === 'DELETE' ? new Response(null, { status: 204 }) : new Response(JSON.stringify(items), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify({ ...validSession, expiresAt: new Date(Date.now() + 60_000).toISOString() })); renderApp('/room/queue'); await screen.findByText('我的歌'); expect(screen.getByText('别人的歌')).toBeInTheDocument(); expect(screen.getByText('朋友 点播')).toBeInTheDocument(); expect(screen.getByText('我已点 1 首 · 房间共 2 首')).toBeInTheDocument(); expect(screen.queryByRole('button', { name: '删除 别人的歌' })).not.toBeInTheDocument(); expect(screen.queryByRole('button', { name: '插播 别人的歌' })).not.toBeInTheDocument(); fireEvent.click(screen.getByRole('button', { name: '删除 我的歌' })); await waitFor(() => expect(screen.queryByText('我的歌')).not.toBeInTheDocument())
  })
  it('translates the server-side guest queue limit', async () => {
    const song = { songId: 'song-1', title: '夜曲', artists: '周杰伦', availability: 'Available' }
    vi.mocked(fetch).mockImplementation(async (url, init) => { if (String(url).startsWith('/api/catalog')) return new Response(JSON.stringify({ items: [song], total: 1, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } }); if (init?.method === 'POST') return new Response(JSON.stringify({ title: 'Guest queue limit was reached.', code: 'queue.guest_limit_reached' }), { status: 409 }); return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } }) })
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); await screen.findByText('夜曲'); fireEvent.click(screen.getByRole('button', { name: '点播 夜曲' })); expect(await screen.findByRole('status')).toHaveTextContent('点歌数量已达到本房间上限')
  })
  it('subscribes without putting the token in the hub URL and renders playback controls on their own tab', async () => {
    realtime.snapshot = { version: 8, roomId: 'room-1', queue: [{ id: 'playing-1', songId: 'song-1', title: '正在唱的歌', requestedByGuestId: 'guest-1', requestedByNickname: '小明', position: 1, status: 'Playing', requestedAt: '2026-09-10T00:00:00Z' }], playback: { playbackId: 'p1', state: 'Playing', position: '00:00:03' } }
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/playback'); await screen.findByText('正在唱的歌'); expect(screen.getByRole('button', { name: '暂停' })).toBeInTheDocument(); expect(screen.getByRole('button', { name: '重唱' })).toBeInTheDocument(); expect(screen.getByRole('button', { name: '切歌' })).toBeInTheDocument(); expect(realtime.lastUrl).toBe('/hubs/room'); expect(realtime.lastUrl).not.toContain('short-lived-token'); expect(realtime.invokeArgs).toEqual(['Subscribe', 'short-lived-token', null])
  })
  it('uses room artwork and seek/audio commands for mobile playback', async () => {
    realtime.snapshot = { version: 9, roomId: 'room-1', queue: [{ id: 'playing-1', songId: 'song-1', title: '海阔天空', artists: 'Beyond', requestedByGuestId: 'guest-1', requestedByNickname: '小明', position: 1, status: 'Playing', requestedAt: '2026-09-10T00:00:00Z' }], playback: { playbackId: 'p1', state: 'Playing', position: '00:00:03' } }
    const initial = { state: 'Playing', volume: 70, audioTrackId: 1, subtitleTrackId: 3, tracks: [{ streamId: 1, type: 'Audio', title: '原唱' }, { streamId: 2, type: 'Audio', title: '伴奏' }, { streamId: 3, type: 'Subtitle', title: '中文' }] }
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = String(url)
      if (path === '/api/catalog/songs/song-1/artwork') return Response.json({ imageUrl: '/beyond.png' })
      if (path === '/api/playback/audio' && init?.method === 'POST') return Response.json({ ...initial, audioTrackId: 2 })
      if (path === '/api/playback/seek' && init?.method === 'POST') return Response.json(initial)
      if (path === '/api/playback') return Response.json(initial)
      return Response.json({})
    })
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/playback')
    expect(await screen.findByRole('img', { name: 'Beyond' })).toHaveAttribute('src', '/beyond.png')
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).startsWith('/api/manage/') && String(url).endsWith('/artwork'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '重唱' }))
    fireEvent.click(await screen.findByRole('button', { name: '原唱伴奏' }))
    await waitFor(() => {
      const calls = vi.mocked(fetch).mock.calls
      expect(calls.some(([url, init]) => String(url) === '/api/playback/seek' && init?.method === 'POST' && String(init.body).includes('"positionSeconds":0'))).toBe(true)
      expect(calls.some(([url, init]) => String(url) === '/api/playback/audio' && init?.method === 'POST' && String(init.body).includes('"streamId":2'))).toBe(true)
      expect(screen.getByRole('button', { name: '原唱伴奏' })).toHaveTextContent('伴奏')
    })
    fireEvent.error(screen.getByRole('img', { name: 'Beyond' }))
    expect(screen.queryByRole('img', { name: 'Beyond' })).not.toBeInTheDocument()
    expect(document.querySelector('.playback-hero .album svg')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: '字幕' })).toBeInTheDocument()
  })
  it('falls back to the mobile music icon and does not switch a single audio track', async () => {
    realtime.snapshot = { version: 10, roomId: 'room-1', queue: [{ id: 'playing-1', songId: 'song-1', title: '单音轨', artists: '歌手', requestedByGuestId: 'guest-1', requestedByNickname: '小明', position: 1, status: 'Playing', requestedAt: '2026-09-10T00:00:00Z' }] }
    vi.mocked(fetch).mockImplementation(async url => {
      const path = String(url)
      if (path.endsWith('/artwork')) return Response.json({ imageUrl: null })
      if (path === '/api/playback') return Response.json({ state: 'Playing', volume: 70, audioTrackId: 7, tracks: [{ streamId: 7, type: 'Audio', title: '伴奏' }] })
      return Response.json({})
    })
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/playback')
    const audioButton = await screen.findByRole('button', { name: '原唱伴奏' })
    expect(audioButton).toBeDisabled(); expect(audioButton).toHaveTextContent('伴奏')
    fireEvent.click(audioButton)
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === '/api/playback/audio')).toBe(false)
    expect(document.querySelector('.playback-hero .album svg')).toBeInTheDocument()
  })
  it('falls back to the mobile music icon when the room artwork request fails', async () => {
    realtime.snapshot = { version: 11, roomId: 'room-1', queue: [{ id: 'playing-1', songId: 'song-1', title: '图片失败', artists: '歌手', requestedByGuestId: 'guest-1', requestedByNickname: '小明', position: 1, status: 'Playing', requestedAt: '2026-09-10T00:00:00Z' }] }
    vi.mocked(fetch).mockImplementation(async url => {
      const path = String(url)
      if (path.endsWith('/artwork')) throw new TypeError('network error')
      if (path === '/api/playback') return Response.json({ state: 'Playing', volume: 70, tracks: [] })
      return Response.json({})
    })
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/playback')
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === '/api/catalog/songs/song-1/artwork')).toBe(true))
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(document.querySelector('.playback-hero .album svg')).toBeInTheDocument()
  })
  it('toggles a favorite from discovery', async () => {
    const song = { songId: 'song-1', title: '收藏测试歌', artists: '歌手', availability: 'Available' }
    vi.mocked(fetch).mockImplementation(async (url) => String(url).startsWith('/api/catalog') ? new Response(JSON.stringify({ items: [song], total: 1, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } }) : new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); await screen.findByText('收藏测试歌'); fireEvent.click(screen.getByRole('button', { name: '收藏 收藏测试歌' })); expect(await screen.findByRole('status')).toHaveTextContent('已收藏《收藏测试歌》'); expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url).includes('/api/library/favorites/song-1') && init?.method === 'PUT')).toBe(true)
  })
  it('uses independent second-level singer language and style menus instead of combined selects', async () => {
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover')
    expect(await screen.findByRole('button', { name: '按歌星' })).toBeInTheDocument(); expect(screen.getByRole('button', { name: '按语种' })).toBeInTheDocument(); expect(screen.getByRole('button', { name: '按风格' })).toBeInTheDocument(); expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '按语种' })); expect(screen.getByRole('button', { name: '粤语' })).toBeInTheDocument(); expect(screen.queryByRole('button', { name: '流行' })).not.toBeInTheDocument()
  })
  it('shows singer cards and searches all songs by the selected exact artist', async () => {
    vi.mocked(fetch).mockImplementation(async url => String(url).startsWith('/api/catalog/artists') ? new Response(JSON.stringify([{ artistId: 'artist-1', name: '周杰伦', songCount: 2 }]), { status: 200, headers: { 'Content-Type': 'application/json' } }) : new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); await screen.findByRole('button', { name: '按歌星' }); fireEvent.click(screen.getByRole('button', { name: '按歌星' })); fireEvent.click(await screen.findByRole('button', { name: '周杰伦' }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes(`artist=${encodeURIComponent('周杰伦')}`))).toBe(true))
  })
  it('opens the all-singers cards from the main singer tab and keeps group filters in the card view', async () => {
    const artistRequests: string[] = []
    vi.mocked(fetch).mockImplementation(async url => {
      const path = String(url)
      if (path.startsWith('/api/catalog/artists')) { artistRequests.push(path); return new Response(JSON.stringify([{ id: 'artist-1', name: '周杰伦', songCount: 2 }]), { status: 200, headers: { 'Content-Type': 'application/json' } }) }
      return new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 50 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover')
    fireEvent.click(await screen.findByRole('button', { name: '按歌星' }))
    expect(await screen.findByRole('button', { name: '周杰伦' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '华语女歌手' }))
    await waitFor(() => expect(artistRequests.some(path => path.includes('artistGroup=' + encodeURIComponent('华语女歌手')))).toBe(true))
    expect(screen.getByRole('button', { name: '周杰伦' })).toBeInTheDocument()
  })
  it('keeps the singer browse view exclusive from the song result list', async () => {
    vi.mocked(fetch).mockImplementation(async url => String(url).startsWith('/api/catalog/artists') ? new Response(JSON.stringify([{ id: 'artist-1', name: '周杰伦', songCount: 2 }]), { status: 200, headers: { 'Content-Type': 'application/json' } }) : new Response(JSON.stringify({ items: [{ songId: 'hidden', title: '不应显示', artists: '歌手', availability: 'Available' }], total: 1, page: 1, pageSize: 50 }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); await screen.findByText('不应显示'); fireEvent.click(screen.getByRole('button', { name: '按歌星' })); await screen.findByRole('button', { name: '周杰伦' }); expect(screen.queryByText('不应显示')).not.toBeInTheDocument(); expect(screen.queryByRole('region', { name: '搜索结果' })).not.toBeInTheDocument()
  })
  it('restores discovery text and search scope after switching to the queue tab', async () => {
    vi.mocked(fetch).mockImplementation(async url => String(url).startsWith('/api/catalog') ? new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 50 }), { status: 200, headers: { 'Content-Type': 'application/json' } }) : new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); const input = await screen.findByPlaceholderText('搜索歌名或歌手'); fireEvent.change(input, { target: { value: 'zhou' } }); fireEvent.click(screen.getByRole('button', { name: '搜索歌名和歌手' })); fireEvent.click(screen.getByRole('link', { name: '已点' })); await screen.findByRole('heading', { name: '房间点歌' }); fireEvent.click(screen.getByRole('link', { name: '点歌' })); expect(await screen.findByPlaceholderText('搜索歌名或歌手')).toHaveValue('zhou'); expect(screen.getByRole('button', { name: '搜索歌名和歌手' })).toHaveClass('active')
  })
  it('inserts an owned queued song without a full page refresh', async () => {
    const item = { id: 'mine-1', songId: 'song-1', title: '我的歌', requestedByGuestId: 'guest-1', requestedByNickname: '小明', position: 1024, status: 'Waiting', requestedAt: '2026-09-10T00:00:00Z' }
    realtime.snapshot = { version: 5, roomId: 'room-1', queue: [item] }; vi.mocked(fetch).mockImplementation(async (url, init) => String(url).endsWith('/insert') && init?.method === 'POST' ? new Response(JSON.stringify({ ...item, position: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } }) : new Response(JSON.stringify([item]), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/queue'); await screen.findByText('我的歌'); fireEvent.click(screen.getByRole('button', { name: '插播 我的歌' })); await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url).endsWith('/insert') && init?.method === 'POST')).toBe(true))
  })
  it('replaces the unused my tab with a playback tab', async () => { sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/discover'); expect(await screen.findByRole('link', { name: '播放' })).toBeInTheDocument(); expect(screen.queryByRole('link', { name: '我的' })).not.toBeInTheDocument() })
  it('loads the favorites page and removes a favorite', async () => {
    vi.mocked(fetch).mockImplementation(async (_url, init) => init?.method === 'PUT' ? new Response(JSON.stringify({ favorite: false }), { status: 200, headers: { 'Content-Type': 'application/json' } }) : new Response(JSON.stringify([{ songId: 'fav-1', title: '心爱歌曲', artists: '歌手', favoritedAt: '2026-09-10T00:00:00Z' }]), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    sessionStorage.setItem('ai-ktv-station.room-session.v1', JSON.stringify(validSession)); renderApp('/room/favorites'); await screen.findByText('心爱歌曲'); fireEvent.click(screen.getByRole('button', { name: '取消收藏 心爱歌曲' })); await waitFor(() => expect(screen.queryByText('心爱歌曲')).not.toBeInTheDocument())
  })
})
