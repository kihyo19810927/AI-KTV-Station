import { ArrowLeft, Check, Copy, Disc3, Download, Heart, Home, Library, ListMusic, Mic2, MonitorPlay, Music2, Pause, Play, QrCode, RefreshCw, RotateCcw, Search, Settings, SkipForward, SlidersHorizontal, Trash2, Upload, Users, Volume2, Wifi } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ApiError } from '../../api/client'
import { RoomRealtimeProvider, useRoomRealtime } from '../../realtime/room-realtime'
import { useSession, type RoomRole } from '../../state/session'
import type { QueueEntry } from '../queue/types'

interface HostRoomResponse { room: { id: string; joinCode: string; maxQueuedSongsPerGuest: number }; host: { token: string; roomId: string; guestId: string; nickname: string; role: RoomRole; expiresAt: string }; joinUrl?: string }
interface SongSearchItem { songId: string; title: string; artists: string; language?: string; category?: string; quality?: string; availability: 'Available' | 'Offline' | 'Unreadable' }
interface ArtistSearchItem { artistId: string; name: string; songCount: number; popularity: number; imageUrl?: string }
interface SongSearchPage { items: SongSearchItem[]; total: number; page: number; pageSize: number; artists?: ArtistSearchItem[] }
interface FavoriteSong { songId: string; title: string; artists: string; favoritedAt: string }
interface PlaybackHistoryItem { id: string; songId: string; title: string; artists: string; outcome: string; startedAt: string; endedAt?: string }
interface PlaybackHistoryPage { items: PlaybackHistoryItem[]; total: number; page: number; pageSize: number }
interface ArtistItem { artistId?: string; id?: string; name: string; songCount: number; imageUrl?: string; avatarUrl?: string }
interface Track { streamId: number; type: 'Audio' | 'Subtitle'; title?: string; language?: string }
interface PlayerFailure { code: string; kind?: string; isRetryable?: boolean; publicMessage: string }
interface PlaybackFailure { id: string; mediaFileId?: string | null; errorCode: string; stage: string; isRetryable: boolean; diagnosticSummary: string; occurredAt: string }
interface PlayerState { state: string; volume: number; tracks?: Track[]; position?: string | number; duration?: string | number; audioTrackId?: number; subtitleTrackId?: number; failure?: PlayerFailure | null }
interface RoomGuest { id: string; nickname: string; role: RoomRole; joinedAt: string; isRevoked: boolean }
interface StationSettings { server: { bindAddress: string; port: number }; storage: { dataDirectory: string; mediaMountRoot: string }; player: { executablePath: string; commandTimeoutSeconds: number }; scanning: { basicIndexOnly: boolean; readNfo: boolean; probeConcurrency: number } }
interface HealthSnapshot { overall: string; components: Array<{ name: string; level: string; summary: string }> }
interface CatalogStats { songCount: number; artistCount: number; mediaCount: number; probedCount: number; failedCount: number }
interface CatalogScanStatus { scanRunId: string; mediaSourceId: string; status: 'Pending' | 'Running' | 'Completed' | 'Failed' | 'Cancelled'; discoveredFiles: number; updatedFiles: number; errorCount: number; indexedFiles: number; probedFiles: number; cachedFiles: number; phase: string; errorCode?: string | null }
type DesktopView = 'songs' | 'artists' | 'language' | 'style' | 'favorites'
type SearchField = 'Any' | 'Title' | 'Artist'
type DesktopNavTarget = 'overview' | 'playback' | 'songs' | 'queue' | 'catalog' | 'room' | 'settings'
type SettingsTab = 'storage' | 'playback' | 'audio' | 'room'
type QueueView = 'waiting' | 'history'

const singerGroups = ['全部', '华语男歌手', '华语女歌手', '华语组合', '欧美歌手', '日本歌手', '韩国歌手', '其他']
const languages = ['全部', '国语', '粤语', '台语', '闽南语', '英语', '日语', '韩语', '纯音乐']
const styles = ['全部', '流行', '经典', '摇滚', '民谣', '儿歌', '舞曲', '影视原声', '纯音乐']
const desktopNavMeta: Record<DesktopNavTarget, { title: string; subtitle: string }> = { overview: { title: '总览', subtitle: '房间状态、播放状态和点歌概览' }, playback: { title: '正在播放', subtitle: '沉浸式播控、音量和音轨设置' }, songs: { title: '电脑点歌', subtitle: '主控机直接搜歌、点歌和管理当前队列' }, queue: { title: '点歌队列', subtitle: '查看等待播放的歌曲并安排下一首' }, catalog: { title: '曲库管理', subtitle: '曲库资产、导入任务和媒体健康状态' }, room: { title: '房间与二维码', subtitle: '把房间分享给手机和家庭成员' }, settings: { title: '设置与诊断', subtitle: '挂载路径、播放器和主机运行信息' } }
const statusLabels: Record<QueueEntry['status'], string> = { Probing: '正在探测', ProbeFailed: '探测失败', Waiting: '等待播放', Preparing: '准备播放', Playing: '正在播放', Paused: '已暂停', Completed: '已播放', Skipped: '已跳过', Failed: '播放失败' }
function avatarColor(name: string) { const colors = ['#f56a00', '#7265e6', '#00a2ae', '#1890ff', '#52c41a', '#eb2f96', '#d58c4e']; let hash = 0; for (const character of name) hash = character.charCodeAt(0) + ((hash << 5) - hash); return colors[Math.abs(hash) % colors.length] }
function seconds(value: string | number | undefined) { if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value); if (typeof value !== 'string') return 0; const parts = value.split(':').map(Number); if (parts.some(part => !Number.isFinite(part))) return 0; return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts.length === 2 ? parts[0] * 60 + parts[1] : Number(parts[0]) || 0 }
function formatClock(value?: string | number) { if (!value) return '--:--'; const total = seconds(value); return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(Math.floor(total % 60)).padStart(2, '0') }
function trackName(track: Track) { return track.title?.trim() || track.language?.trim() || (track.type === 'Audio' ? '音轨 ' + track.streamId : '字幕 ' + track.streamId) }
function blankSettings(): StationSettings { return { server: { bindAddress: '0.0.0.0', port: 5090 }, storage: { dataDirectory: 'data', mediaMountRoot: '' }, player: { executablePath: '', commandTimeoutSeconds: 10 }, scanning: { basicIndexOnly: false, readNfo: false, probeConcurrency: 1 } } }
const recoverableRoomCodes = new Set(['auth.token_expired', 'auth.token_invalid', 'auth.token_revoked', 'auth.room_closed'])

export function DesktopLandingPage() {
  const { api, setSession } = useSession()
  const [room, setRoom] = useState<HostRoomResponse | null>(null)
  const [error, setError] = useState('')
  const initialized = useRef(false)
  useEffect(() => { if (initialized.current) return; initialized.current = true; const controller = new AbortController(); api.post<HostRoomResponse>('/api/manage/room/ensure', { hostNickname: '主持人', maxQueuedSongsPerGuest: 100 }, controller.signal).then(result => { setRoom(result); setSession({ ...result.host, roomName: '客厅 KTV' }) }).catch(value => { if (!(value instanceof DOMException && value.name === 'AbortError')) setError(value instanceof ApiError ? value.message : '无法在本机创建 KTV 房间。') }); return () => controller.abort() }, [api, setSession])
  if (error) return <main className="desk-loading-shell"><section className="desk-error"><Music2 /><h1>主控未就绪</h1><p>{error}</p><button onClick={() => window.location.reload()}>重试</button></section></main>
  if (!room) return <main className="desk-loading-shell"><section className="desk-loading"><Music2 /><p>正在恢复家庭 KTV 房间…</p></section></main>
  return <RoomRealtimeProvider><DesktopRoomPage room={room.room} joinUrl={room.joinUrl} /></RoomRealtimeProvider>
}

function DesktopRoomPage({ room, joinUrl: preferredJoinUrl }: { room: HostRoomResponse['room']; joinUrl?: string }) {
  const { api, setSession } = useSession()
  const { queue, playback, connectionStatus, addQueueItem, updateQueueItem } = useRoomRealtime()
  const [view, setView] = useState<DesktopView>('artists')
  const [navTarget, setNavTarget] = useState<DesktopNavTarget>('songs')
  const [searchText, setSearchText] = useState('')
  const [submittedText, setSubmittedText] = useState('')
  const [searchField, setSearchField] = useState<SearchField>('Any')
  const [language, setLanguage] = useState('')
  const [style, setStyle] = useState('')
  const [artistGroup, setArtistGroup] = useState('')
  const [artistPage, setArtistPage] = useState(1)
  const [page, setPage] = useState(1)
  const [result, setResult] = useState<SongSearchPage | null>(null)
  const [artists, setArtists] = useState<ArtistItem[]>([])
  const [favorites, setFavorites] = useState<FavoriteSong[]>([])
  const [history, setHistory] = useState<PlaybackHistoryItem[]>([])
  const [queueView, setQueueView] = useState<QueueView>('waiting')
  const [guests, setGuests] = useState<RoomGuest[]>([])
  const [settings, setSettings] = useState<StationSettings>(() => blankSettings())
  const [health, setHealth] = useState<HealthSnapshot | null>(null)
  const [catalogStats, setCatalogStats] = useState<CatalogStats | null>(null)
  const [catalogScan, setCatalogScan] = useState<CatalogScanStatus | null>(null)
  const [startingCatalogScan, setStartingCatalogScan] = useState(false)
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('storage')
  const [indexPath, setIndexPath] = useState('')
  const [importRoot, setImportRoot] = useState('')
  const [loading, setLoading] = useState(false)
  const [artistLoading, setArtistLoading] = useState(false)
  const [importing, setImporting] = useState(false)
  const [savingSettings, setSavingSettings] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [roomRecoveryNeeded, setRoomRecoveryNeeded] = useState(false)
  const [recoveringRoom, setRecoveringRoom] = useState(false)
  const [requestingId, setRequestingId] = useState('')
  const [pendingControl, setPendingControl] = useState('')
  const [copied, setCopied] = useState(false)
  const [qrRevision, setQrRevision] = useState(0)
  const [playerState, setPlayerState] = useState<PlayerState | null>(null)
  const [artwork, setArtwork] = useState<{ songId: string; imageUrl: string | null } | null>(null)
  const [recentFailures, setRecentFailures] = useState<PlaybackFailure[]>([])
  const [lastHealthyAt, setLastHealthyAt] = useState(0)
  const [volumeDraft, setVolumeDraft] = useState(80)
  const [volumeDragging, setVolumeDragging] = useState(false)
  const [positionDraft, setPositionDraft] = useState(0)
  const [positionDragging, setPositionDragging] = useState(false)
  const [controlPanel, setControlPanel] = useState<'volume' | null>(null)
  const [artistDrilldown, setArtistDrilldown] = useState(false)
  const volumeTimer = useRef<number | undefined>(undefined)
  const waitingQueue = useMemo(() => queue.filter(item => !['Completed', 'Skipped', 'Failed', 'Playing', 'Paused'].includes(item.status)).sort((a, b) => a.position - b.position), [queue])
  const currentSong = useMemo(() => queue.find(item => item.status === 'Playing' || item.status === 'Paused') ?? queue.find(item => item.status === 'Preparing'), [queue])
  const artistPageSize = 24
  const artistTotalPages = Math.max(1, Math.ceil(artists.length / artistPageSize))
  const visibleArtists = artists.slice((artistPage - 1) * artistPageSize, artistPage * artistPageSize)
  const joinUrl = preferredJoinUrl ?? window.location.origin + '/join?code=' + encodeURIComponent(room.joinCode)
  const qrUrl = '/api/manage/qr?content=' + encodeURIComponent(joinUrl) + '&v=' + qrRevision
  const filterOptions = view === 'artists' ? singerGroups : view === 'language' ? languages : view === 'style' ? styles : []
  useEffect(() => { if (playerState?.state === 'Playing' || playerState?.state === 'Paused') setLastHealthyAt(Date.now()) }, [playerState])

  useEffect(() => { const controller = new AbortController(); api.get<FavoriteSong[]>('/api/manage/library/favorites', controller.signal).then(items => setFavorites(Array.isArray(items) ? items : [])).catch(() => undefined); return () => controller.abort() }, [api])
  useEffect(() => { let disposed = false; const refresh = () => api.get<PlayerState>('/api/playback').then(value => { if (!disposed) setPlayerState(value) }).catch(() => undefined); void refresh(); const timer = window.setInterval(refresh, 2000); return () => { disposed = true; window.clearInterval(timer); if (volumeTimer.current) window.clearTimeout(volumeTimer.current) } }, [api])
  useEffect(() => {
    if (!currentSong?.songId) { setArtwork(null); return }
    const controller = new AbortController()
    const songId = currentSong.songId
    api.get<{ imageUrl?: string }>('/api/manage/catalog/songs/' + songId + '/artwork', controller.signal)
      .then(value => setArtwork({ songId, imageUrl: value.imageUrl ?? null }))
      .catch(() => { if (!controller.signal.aborted) setArtwork({ songId, imageUrl: null }) })
    return () => controller.abort()
  }, [api, currentSong?.songId])
  useEffect(() => { if (playerState && !volumeDragging && Number.isFinite(playerState.volume)) setVolumeDraft(playerState.volume) }, [playerState?.volume, volumeDragging])
  useEffect(() => { if (!notice || roomRecoveryNeeded) return; const timer = window.setTimeout(() => setNotice(''), 3600); return () => window.clearTimeout(timer) }, [notice, roomRecoveryNeeded])
  useEffect(() => { if (navTarget !== 'playback') return; let disposed = false; const refresh = () => api.get<PlaybackFailure[]>('/api/manage/playback/failures?count=5').then(value => { if (!disposed) setRecentFailures(Array.isArray(value) ? value : []) }).catch(() => undefined); void refresh(); const timer = window.setInterval(refresh, 2000); return () => { disposed = true; window.clearInterval(timer) } }, [api, navTarget])
  useEffect(() => { if (!positionDragging) setPositionDraft(seconds(playerState?.position ?? playback?.position)) }, [playerState?.position, playback?.position, positionDragging])
  useEffect(() => { if (view !== 'artists') return; const controller = new AbortController(); const query = artistGroup ? '?artistGroup=' + encodeURIComponent(artistGroup) : ''; setArtistLoading(true); api.get<ArtistItem[]>('/api/catalog/artists' + query, controller.signal).then(items => { const next = Array.isArray(items) ? items : []; setArtists(next); setArtistPage(current => Math.min(current, Math.max(1, Math.ceil(next.length / artistPageSize)))) }).catch(value => { if (!(value instanceof DOMException && value.name === 'AbortError')) setError('歌手列表暂时无法访问。') }).finally(() => { if (!controller.signal.aborted) setArtistLoading(false) }); return () => controller.abort() }, [api, artistGroup, view])
  useEffect(() => { if (view === 'artists' || view === 'favorites') return; if (!submittedText && !language && !style) { setResult(null); setLoading(false); return }; const controller = new AbortController(); setLoading(true); setError(''); const params = new URLSearchParams({ page: String(page), pageSize: '20', sort: 'Relevance' }); if (submittedText) params.set('text', submittedText); if (searchField !== 'Any') params.set('field', searchField); if (language) params.set('language', language); if (style) params.set('category', style); api.get<SongSearchPage>('/api/catalog/search?' + params, controller.signal).then(setResult).catch(value => { if (!(value instanceof DOMException && value.name === 'AbortError')) setError(value instanceof ApiError ? value.message : '曲库暂时无法访问。') }).finally(() => { if (!controller.signal.aborted) setLoading(false) }); return () => controller.abort() }, [api, language, page, searchField, style, submittedText, view])
  useEffect(() => { if (!['catalog', 'settings', 'room'].includes(navTarget)) return; const controller = new AbortController(); api.get<StationSettings>('/api/manage/settings', controller.signal).then(value => { if (value?.storage) { setSettings(value); setImportRoot(value.storage.mediaMountRoot) } }).catch(() => undefined); api.get<HealthSnapshot>('/api/manage/health', controller.signal).then(value => setHealth(Array.isArray(value?.components) ? value : null)).catch(() => undefined); if (navTarget === 'room') api.get<RoomGuest[]>('/api/manage/room/' + room.id + '/guests', controller.signal).then(items => setGuests(Array.isArray(items) ? items : [])).catch(() => setGuests([])); return () => controller.abort() }, [api, navTarget, room.id])
  useEffect(() => { if (navTarget !== 'catalog') return; const controller = new AbortController(); api.get<CatalogStats>('/api/manage/catalog/stats', controller.signal).then(value => { if (Number.isFinite(value?.songCount) && Number.isFinite(value?.artistCount)) setCatalogStats(value) }).catch(() => setCatalogStats(null)); return () => controller.abort() }, [api, navTarget])
  useEffect(() => {
    if (!catalogScan || catalogScan.status === 'Completed' || catalogScan.status === 'Failed' || catalogScan.status === 'Cancelled') return
    let disposed = false
    let timer = 0
    const poll = async () => {
      try {
        const latest = await api.get<CatalogScanStatus>('/api/scans/' + catalogScan.scanRunId)
        if (disposed) return
        setCatalogScan(latest)
        if (latest.status === 'Completed') {
          setNotice('曲库检查完成：遍历 ' + latest.discoveredFiles + ' 个路径，新增 ' + latest.updatedFiles + ' 首，探测 ' + latest.probedFiles + ' 首，错误 ' + latest.errorCount + ' 个。')
          const stats = await api.get<CatalogStats>('/api/manage/catalog/stats')
          if (!disposed) setCatalogStats(stats)
          return
        }
        if (latest.status === 'Failed' || latest.status === 'Cancelled') {
          setNotice(latest.status === 'Cancelled' ? '曲库检查已取消。' : '曲库检查失败：' + (latest.errorCode ?? '未知错误'))
          return
        }
      } catch (value) {
        if (!disposed) setNotice(value instanceof ApiError ? '读取扫描进度失败：' + value.message : '读取扫描进度失败。')
      }
      if (!disposed) timer = window.setTimeout(() => void poll(), 900)
    }
    timer = window.setTimeout(() => void poll(), 400)
    return () => { disposed = true; window.clearTimeout(timer) }
  }, [api, catalogScan?.scanRunId, catalogScan?.status])
  useEffect(() => { if (navTarget !== 'queue') return; const controller = new AbortController(); api.get<PlaybackHistoryPage>('/api/library/history?page=1&pageSize=30', controller.signal).then(value => setHistory(Array.isArray(value?.items) ? value.items.filter(item => item.outcome === 'Completed') : [])).catch(() => setHistory([])); return () => controller.abort() }, [api, navTarget, queue.length])

  function selectView(next: DesktopView) { setView(next); setArtistDrilldown(false); setNavTarget('songs'); setError(''); setPage(1); if (next === 'artists') { setArtistGroup(''); setArtistPage(1) }; if (next === 'songs') { setLanguage(''); setStyle('') } }
  function selectFilter(value: string) { if (view === 'artists') { setArtistGroup(value === '全部' ? '' : value); setArtistPage(1) } else if (view === 'language') { setLanguage(value === '全部' ? '' : value); setStyle(''); setPage(1) } else if (view === 'style') { setStyle(value === '全部' ? '' : value); setLanguage(''); setPage(1) } }
  function navigateTo(target: DesktopNavTarget) { setNavTarget(target); if (target === 'songs') selectView(view === 'favorites' ? 'songs' : view); setNotice('') }
  function operationError(value: unknown, fallback: string) { if (value instanceof ApiError && recoverableRoomCodes.has(value.problem.code)) { setRoomRecoveryNeeded(true); return '房间连接已超时。点击“重新连接房间”可恢复主控权限，当前队列不会丢失。' }; return value instanceof ApiError ? value.message : fallback }
  async function recoverRoom() { if (recoveringRoom) return; setRecoveringRoom(true); try { const result = await api.post<HostRoomResponse>('/api/manage/room/ensure', { hostNickname: '主持人', maxQueuedSongsPerGuest: room.maxQueuedSongsPerGuest }); setSession({ ...result.host, roomName: '客厅 KTV' }); setRoomRecoveryNeeded(false); setNotice('房间连接已恢复，可以继续操作。') } catch (value) { setNotice(value instanceof ApiError ? '重新连接失败：' + value.message + '。请重启 AI-KTV Station 后重试。' : '重新连接失败，请重启 AI-KTV Station 后重试。') } finally { setRecoveringRoom(false) } }
  function submitSearch(event?: FormEvent) { event?.preventDefault(); setSearchField('Any'); setArtistDrilldown(false); setSubmittedText(searchText.trim()); setPage(1); setView('songs'); setNavTarget('songs'); setError('') }
  async function requestSong(song: SongSearchItem | FavoriteSong) { if (requestingId) return; if (queue.some(item => item.songId === song.songId && !['Completed', 'Skipped', 'Failed'].includes(item.status))) { setNotice('《' + song.title + '》已经在队列中。'); return }; setRequestingId(song.songId); setNotice(''); try { addQueueItem(await api.post<QueueEntry>('/api/queue', { songId: song.songId })); setNotice('已点播《' + song.title + '》') } catch (value) { setNotice(value instanceof ApiError ? value.message : '点歌失败，请稍后重试。') } finally { setRequestingId('') } }
  async function queueInsert(item: QueueEntry) { if (pendingControl) return; setPendingControl(item.id); setNotice(''); try { updateQueueItem(await api.post<QueueEntry>('/api/queue/' + item.id + '/insert', {})); setNotice('《' + item.title + '》已插入当前播放的下一首。') } catch (value) { setNotice(value instanceof ApiError ? value.message : '无法插播这首歌。') } finally { setPendingControl('') } }
  async function queueRemove(item: QueueEntry) { if (pendingControl) return; setPendingControl(item.id); setNotice(''); try { await api.delete('/api/queue/' + item.id); setNotice('已从队列移除《' + item.title + '》。') } catch (value) { setNotice(value instanceof ApiError ? value.message : '无法移除这首歌。') } finally { setPendingControl('') } }
  async function clearWaitingQueue() { if (pendingControl || waitingQueue.length === 0) return; setPendingControl('clear'); setNotice(''); try { await Promise.all(waitingQueue.map(item => api.delete('/api/queue/' + item.id))); setNotice('等待队列已清空。') } catch (value) { setNotice(value instanceof ApiError ? value.message : '队列未能完全清空，请重试。') } finally { setPendingControl('') } }
  async function toggleDesktopFavorite(song: SongSearchItem | FavoriteSong) {
    const favorite = !favorites.some(item => item.songId === song.songId)
    try {
      await api.put('/api/manage/library/favorites/' + song.songId, { favorite })
      setFavorites(current => favorite
        ? [{ songId: song.songId, title: song.title, artists: song.artists, favoritedAt: new Date().toISOString() }, ...current.filter(item => item.songId !== song.songId)]
        : current.filter(item => item.songId !== song.songId))
      setNotice(favorite ? '已加入电脑主控收藏《' + song.title + '》' : '已取消收藏《' + song.title + '》')
    } catch (value) { setNotice(value instanceof ApiError ? value.message : '收藏操作失败。') }
  }
  async function playbackControl(action: 'play' | 'pause' | 'skip') { if (pendingControl) return; setPendingControl(action); setNotice(''); try { setPlayerState(await api.post<PlayerState>('/api/playback/' + action, {})) } catch (value) { setNotice(operationError(value, '播放控制失败。')) } finally { setPendingControl('') } }
  async function playbackCommand(path: string, body?: unknown) { setNotice(''); try { setPlayerState(await api.post<PlayerState>(path, body)) } catch (value) { setNotice(operationError(value, '播放控制失败，请稍后重试。')) } }
  function updateVolume(value: number) { setVolumeDraft(value); setPlayerState(current => current ? { ...current, volume: value } : current); if (volumeTimer.current) window.clearTimeout(volumeTimer.current); volumeTimer.current = window.setTimeout(() => void playbackCommand('/api/playback/volume', { volume: value }), 160) }
  function updatePosition(value: number) { setPositionDraft(value); setPlayerState(current => current ? { ...current, position: value } : current) }
  function commitPosition() { setPositionDragging(false); void playbackCommand('/api/playback/seek', { positionSeconds: positionDraft }) }
  async function copyJoinUrl() { try { await navigator.clipboard.writeText(joinUrl); setCopied(true); window.setTimeout(() => setCopied(false), 1600) } catch { setNotice('请手动输入房间码 ' + room.joinCode) } }
  function chooseArtist(artist: ArtistItem) { setSearchText(artist.name); setSubmittedText(artist.name); setSearchField('Artist'); setLanguage(''); setStyle(''); setPage(1); setArtistDrilldown(true); setView('songs'); setNavTarget('songs') }
  function showSongVersions(song: SongSearchItem | FavoriteSong) { setSearchText(song.title); setSubmittedText(song.title); setSearchField('Any'); setLanguage(''); setStyle(''); setPage(1); setArtistDrilldown(false); setView('songs'); setNavTarget('songs') }
  function returnToArtists() { setView('artists'); setArtistDrilldown(false); setResult(null); setError('') }
  async function saveSettings() { setSavingSettings(true); setNotice(''); try { await api.put('/api/manage/settings', settings); setNotice('设置已保存，重启主机服务后生效。') } catch (value) { setNotice(value instanceof ApiError ? value.message : '设置保存失败。') } finally { setSavingSettings(false) } }
  async function importCatalog() { if (!indexPath.trim() || !importRoot.trim()) { setNotice('请填写 JSON/JSONL 路径和媒体挂载路径。'); return }; setImporting(true); setNotice('正在导入曲库，完成前请不要关闭页面…'); try { const result = await api.post<{ read: number; added: number; skipped: number; errors: number }>('/api/manage/catalog/import', { indexPath: indexPath.trim(), mountRoot: importRoot.trim() }); setNotice('曲库导入完成：读取 ' + result.read + '，新增 ' + result.added + '，跳过 ' + result.skipped + '，错误 ' + result.errors + '。') } catch (value) { setNotice(value instanceof ApiError ? value.message : '曲库导入失败。') } finally { setImporting(false) } }
  async function scanCatalogForNewSongs() {
    if (!importRoot.trim()) { setNotice('请先在设置中填写当前媒体挂载路径，并完成一次初始曲库导入。'); return }
    setStartingCatalogScan(true)
    setNotice('扫描任务已提交，后台正在检查新歌曲…')
    try {
      const status = await api.post<CatalogScanStatus>('/api/manage/catalog/scan', { mountRoot: importRoot.trim() })
      setCatalogScan(status)
    } catch (value) { setNotice(value instanceof ApiError ? value.message : '无法启动曲库扫描。') }
    finally { setStartingCatalogScan(false) }
  }
  async function cancelCatalogScan() {
    if (!catalogScan) return
    try { await api.post('/api/scans/' + catalogScan.scanRunId + '/cancel'); setNotice('已请求取消曲库检查。') }
    catch (value) { setNotice(value instanceof ApiError ? value.message : '无法取消曲库检查。') }
  }
  async function showQrOnPlayer() { setNotice('正在把二维码显示到 MV 画面…'); try { const result = await api.post<{ durationSeconds: number }>('/api/manage/room/qr-overlay', { content: joinUrl }); setNotice('二维码已显示在 MV 画面左上角，' + result.durationSeconds + ' 秒后自动隐藏。') } catch (value) { setNotice(value instanceof ApiError ? value.message : '二维码投屏失败，请确认播放器已启动。') } }

  const songs = view === 'favorites' ? favorites : result?.items ?? []
  const resultTitle = view === 'artists' ? (artistGroup || '热门') + '歌手' : view === 'favorites' ? '我的收藏' : view === 'language' && language ? language + '歌曲' : view === 'style' && style ? style + '歌曲' : searchField === 'Artist' && submittedText ? submittedText + '的歌曲' : submittedText ? '搜索结果' : '热门歌曲'
  const songTotalPages = Math.max(1, Math.ceil((result?.total ?? 0) / (result?.pageSize || 20)))
  const resultCount = view === 'artists' ? artists.length + ' 位歌手 · 已显示 ' + visibleArtists.length : view === 'favorites' ? favorites.length + ' 首' : result ? '找到 ' + result.total + ' 首 · 第 ' + result.page + ' / ' + songTotalPages + ' 页' : loading ? '加载中…' : submittedText || language || style ? '暂无结果' : '输入关键词后开始检索'
  const connectionText = { connecting: '连接中', connected: '服务在线', reconnecting: '重新连接中', offline: '连接断开' }[connectionStatus]
  const playbackState = playerState?.state ?? playback?.state
  const recentFailure = recentFailures.find(failure => Date.parse(failure.occurredAt) > lastHealthyAt && Date.now() - Date.parse(failure.occurredAt) < 30000)
  const playbackPosition = playerState?.position ?? playback?.position
  const playbackDuration = playerState?.duration ?? playback?.duration
  const duration = Math.max(1, seconds(playbackDuration))
  const progress = Math.min(100, Math.max(0, positionDraft / duration * 100))
  const tracks = Array.isArray(playerState?.tracks) ? playerState.tracks : []
  const audioTracks = tracks.filter(track => track.type === 'Audio')

  async function cycleAudioTrack() {
    if (pendingControl) return
    if (audioTracks.length < 2) { setNotice('当前歌曲只有一条音轨，无法切换'); return }
    setPendingControl('audio')
    try {
      const index = audioTracks.findIndex(track => track.streamId === playerState?.audioTrackId)
      const nextTrack = audioTracks[(index + 1) % audioTracks.length]
      setPlayerState(await api.post<PlayerState>('/api/playback/audio', { streamId: nextTrack.streamId }))
      setNotice('已切换至 ' + trackName(nextTrack))
    } catch (value) { setNotice(value instanceof ApiError ? value.message : '音轨切换失败') }
    finally { setPendingControl('') }
  }
  function playerControls(compact = false) {
    return <div className={compact ? 'ktv-player-actions compact' : 'ktv-player-actions'}>
      <button type="button" title={playbackState === 'Playing' ? '暂停' : '播放'} aria-label={playbackState === 'Playing' ? '暂停' : '播放'} disabled={pendingControl !== ''} onClick={() => void playbackControl(playbackState === 'Playing' ? 'pause' : 'play')}>{playbackState === 'Playing' ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}</button>
      <button type="button" title="切歌" aria-label="切歌" disabled={pendingControl !== '' || !currentSong} onClick={() => void playbackControl('skip')}><SkipForward aria-hidden="true" /></button>
      <button type="button" title="重唱" aria-label="重唱" disabled={pendingControl !== '' || !currentSong} onClick={() => void playbackCommand('/api/playback/seek', { positionSeconds: 0 })}><RotateCcw aria-hidden="true" /></button>
      <button type="button" title={'原唱伴奏 · 当前音轨 ' + (playerState?.audioTrackId ?? '未知')} aria-label="原唱伴奏" disabled={pendingControl !== '' || !currentSong} onClick={() => void cycleAudioTrack()}><Mic2 aria-hidden="true" /></button>
      <button type="button" title="音量" aria-label="音量" className={controlPanel === 'volume' ? 'selected' : ''} onClick={() => setControlPanel(current => current === 'volume' ? null : 'volume')}><Volume2 aria-hidden="true" /></button>
    </div>
  }
  function trackPanel() { return controlPanel === 'volume' ? <div role="dialog" aria-label="调整音量" style={{ position: 'fixed', bottom: 90, right: 32, zIndex: 100, background: '#291c3c', border: '1px solid #79658c', borderRadius: 18, padding: 20, boxShadow: '0 12px 32px #0008' }}><div><strong>主输出音量 {Math.round(volumeDraft)}%</strong><button type="button" aria-label="关闭音量" onClick={() => setControlPanel(null)}>×</button></div><input aria-label="音量" type="range" min="0" max="100" value={volumeDraft} onPointerDown={() => setVolumeDragging(true)} onChange={event => updateVolume(Number(event.target.value))} onPointerUp={() => setVolumeDragging(false)} /></div> : null }
  function renderPlaybackPage() { const failureMessage = playbackState === 'Playing' || playbackState === 'Paused' ? null : playerState?.failure?.publicMessage ?? recentFailure?.diagnosticSummary; return <div className="ktv-playback-dashboard"><section className="ktv-utility-panel ktv-playback-main"><div className="ktv-playback-art">{artwork?.songId === currentSong?.songId && artwork?.imageUrl ? <img src={artwork.imageUrl} alt={currentSong?.artists || '歌手头像'} style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '50%' }} onError={() => setArtwork(null)} /> : <><Disc3 aria-hidden="true" /><span>{(currentSong?.artists || 'AI-KTV').trim().slice(0, 1)}</span></>}</div><div className="ktv-utility-panel-head"><div><span className="ktv-utility-kicker">NOW PLAYING</span><h2>{currentSong?.title ?? '暂无歌曲'}</h2><p>{currentSong ? currentSong.artists + ' · ' + currentSong.requestedByNickname + ' 点播' : '点歌后将在这里显示歌名和歌手'}</p></div><span className="ktv-live-pill">● {playbackState === 'Playing' ? '播放中' : '待机'}</span></div>{failureMessage && <div className="ktv-playback-diagnostic" role="alert"><strong>最近一次播放异常</strong><span>{failureMessage}</span><small>错误码：{playerState?.failure?.code ?? recentFailure?.errorCode ?? 'unknown'} · 阶段：{recentFailure?.stage ?? 'Playback'}</small></div>}<input className="ktv-large-seek" aria-label="播放进度" type="range" min="0" max={duration} step="1" value={Math.min(positionDraft, duration)} onPointerDown={() => setPositionDragging(true)} onChange={event => updatePosition(Number(event.target.value))} onPointerUp={commitPosition} /><div className="ktv-utility-time"><span>{formatClock(playbackPosition)}</span><span>{formatClock(playbackDuration)}</span></div>{playerControls()}{trackPanel()}<div className="ktv-effects"><span>气氛音效</span><button type="button" className="ktv-ghost-button" onClick={() => setNotice('气氛音效将在音频设备配置完成后启用。')}>👏 掌声</button><button type="button" className="ktv-ghost-button" onClick={() => setNotice('气氛音效将在音频设备配置完成后启用。')}>🎉 欢呼</button><button type="button" className="ktv-ghost-button" onClick={() => setNotice('升降调需要媒体音频滤镜支持，当前版本保留入口。')}>升降调</button></div></section><aside className="ktv-utility-panel ktv-playback-up-next"><div className="ktv-utility-panel-head"><div><span className="ktv-utility-kicker">UP NEXT</span><h3>接下来播放</h3><p>{waitingQueue.length} 首等待播放</p></div><ListMusic aria-hidden="true" /></div>{waitingQueue.slice(0, 5).map((item, index) => <div className="ktv-preview-row" key={item.id}><span>{String(index + 1).padStart(2, '0')}</span><div><strong>{item.title}</strong><small>{item.artists || '未知歌手'} · {item.requestedByNickname}</small></div><button type="button" aria-label={'插播' + item.title} className="ktv-insert" disabled={pendingControl !== '' || item.status === 'ProbeFailed'} onClick={() => void queueInsert(item)}><MonitorPlay aria-hidden="true" /></button></div>)}{waitingQueue.length === 0 && <p className="ktv-empty">队列为空</p>}</aside><section className="ktv-utility-panel ktv-audio-status"><div><Wifi aria-hidden="true" /><strong>主输出设备</strong><span>播放器通过内置音频设备输出</span></div><div><SlidersHorizontal aria-hidden="true" /><strong>伴奏 / 原唱</strong><span>{audioTracks.length > 0 ? audioTracks.length + ' 条音轨可选' : '随媒体自动识别'}</span></div><div><Volume2 aria-hidden="true" /><strong>当前音量</strong><span>{Math.round(volumeDraft)}%</span></div></section></div> }
  function renderRoomPage() { const onlineGuests = Array.isArray(guests) ? guests.filter(guest => !guest.isRevoked && guest.role !== 'Host') : []; return <section className="ktv-room-dashboard"><section className="ktv-utility-panel ktv-room-qr"><div className="ktv-utility-panel-head"><div><span className="ktv-utility-kicker">ROOM ACCESS</span><h2>扫码加入今晚的歌局</h2><p>手机连接与主机相同的 Wi‑Fi 后，用相机扫描二维码即可点歌。</p></div><QrCode aria-hidden="true" /></div><div className="ktv-qr-layout"><div className="ktv-qr-frame"><img src={qrUrl} alt={'扫码加入房间 ' + room.joinCode} /><span>AI-KTV</span></div><div className="ktv-room-actions"><button type="button" className="ktv-gradient-button" onClick={() => void copyJoinUrl()}><Copy aria-hidden="true" />{copied ? '已复制加入链接' : '复制加入链接'}</button><a className="ktv-ghost-button" href={qrUrl} download={'AI-KTV-' + room.joinCode + '.png'}><Download aria-hidden="true" />保存二维码</a><button type="button" className="ktv-ghost-button" onClick={() => setQrRevision(value => value + 1)}><RefreshCw aria-hidden="true" />刷新二维码</button><button type="button" className="ktv-ghost-button" onClick={() => void showQrOnPlayer()}><MonitorPlay aria-hidden="true" />投到 MV 屏幕</button></div></div></section><section className="ktv-utility-panel ktv-room-info"><span className="ktv-utility-kicker">ROOM CODE</span><h3>{room.joinCode}</h3><p>{joinUrl}</p><div className="ktv-wifi-hint"><Wifi aria-hidden="true" /><span>请让手机连接与主机相同的 Wi‑Fi，使用 4G/5G 可能无法访问。</span></div><div className="ktv-guest-head"><strong>在线成员</strong><span>{onlineGuests.length} 台手机</span></div><div className="ktv-guest-list">{onlineGuests.map(guest => <div key={guest.id}><Users aria-hidden="true" /><span>{guest.nickname}</span><small>已加入</small></div>)}{onlineGuests.length === 0 && <p>还没有手机访客加入</p>}</div></section></section> }
  function renderCatalogPage() { const mountStatus = health && Array.isArray(health.components) ? health.components.find(item => item.name === '媒体挂载') : undefined; return <div className="ktv-catalog-dashboard"><section className="ktv-catalog-stats"><div><span>歌曲</span><strong>{catalogStats?.songCount ?? '—'}</strong><small>索引歌曲总数</small></div><div><span>歌手</span><strong>{catalogStats?.artistCount ?? '—'}</strong><small>已收录歌手</small></div><div><span>媒体挂载</span><strong>{settings.storage.mediaMountRoot || '未设置'}</strong><small>{mountStatus?.summary ?? '等待检查'}</small></div><div><span>音轨探测</span><strong>{catalogStats ? catalogStats.probedCount + '/' + catalogStats.mediaCount : '—'}</strong><small>{catalogStats?.failedCount ? catalogStats.failedCount + ' 个最近失败' : '按需探测，结果写入数据库'}</small></div></section><section className="ktv-utility-panel ktv-catalog-import"><div className="ktv-utility-panel-head"><div><span className="ktv-utility-kicker">CATALOG IMPORT</span><h2>导入或更新曲库</h2><p>JSON/JSONL 只保存相对路径；更换电脑盘符时，只修改挂载路径即可，不会重复生成歌曲。</p></div><Library aria-hidden="true" /></div><label>索引文件路径<input value={indexPath} onChange={event => setIndexPath(event.target.value)} placeholder={'例如 D:\\\\data\\\\ktv_songs_index.json'} /></label><label>媒体挂载路径<input value={importRoot} onChange={event => setImportRoot(event.target.value)} placeholder={'例如 Z:\\\\KTV'} /></label><div className="ktv-utility-actions"><button type="button" className="ktv-gradient-button" disabled={importing} onClick={() => void importCatalog()}><Upload aria-hidden="true" />{importing ? '导入中…' : '导入并重建索引'}</button><button type="button" className="ktv-ghost-button" onClick={() => navigateTo('settings')}>设置挂载路径</button></div></section><section className="ktv-utility-panel ktv-catalog-tools"><span className="ktv-utility-kicker">HEALTH CHECK</span><h2>曲库健康状态</h2><p>远端文件不可用时保留索引，只显示为离线，避免重新挂载后重复导入。</p><div className="ktv-diagnostic-list">{(health && Array.isArray(health.components) ? health.components : []).map(item => <div key={item.name}><span>{item.name}</span><strong className={'level-' + item.level}>{item.summary}</strong></div>)}</div><button type="button" className="ktv-ghost-button" onClick={() => navigateTo('songs')}>返回电脑点歌</button></section></div> }
  function renderSettingsPage() { const tabs: Array<[SettingsTab, string]> = [['storage', '曲库存储'], ['playback', '播放与显示'], ['audio', '音频伴奏'], ['room', '房间系统']]; return <section className="ktv-utility-panel ktv-settings-page"><div className="ktv-utility-panel-head"><div><span className="ktv-utility-kicker">SETTINGS & DIAGNOSTICS</span><h2>设置与诊断</h2><p>主机配置只在本机保存。修改挂载路径后，重新导入会复用原有曲库来源。</p></div><Settings aria-hidden="true" /></div><div className="ktv-settings-tabs" role="tablist">{tabs.map(([value, label]) => <button type="button" role="tab" aria-selected={settingsTab === value} className={settingsTab === value ? 'active' : ''} key={value} onClick={() => setSettingsTab(value)}>{label}</button>)}</div>{settingsTab === 'storage' && <div className="ktv-settings-form"><label>曲库数据目录<input value={settings.storage.dataDirectory} onChange={event => setSettings(current => ({ ...current, storage: { ...current.storage, dataDirectory: event.target.value } }))} /></label><label>媒体挂载路径<input value={settings.storage.mediaMountRoot} onChange={event => setSettings(current => ({ ...current, storage: { ...current.storage, mediaMountRoot: event.target.value } }))} placeholder={'例如 Z:\\\\KTV'} /></label><p className="ktv-form-hint">这里填写当前电脑实际挂载的盘符或目录；路径变化不会创建第二套曲库。</p></div>}{settingsTab === 'playback' && <div className="ktv-settings-form"><label>播放器路径<input value={settings.player.executablePath} readOnly placeholder={'优先使用程序内置 tools\\\\mpv.exe'} /></label><label>命令超时（秒）<input type="number" min="1" max="60" value={settings.player.commandTimeoutSeconds} onChange={event => setSettings(current => ({ ...current, player: { ...current.player, commandTimeoutSeconds: Number(event.target.value) } }))} /></label><p className="ktv-form-hint">播放器与 ffprobe 发布时随程序提供，普通用户无需另行安装。</p></div>}{settingsTab === 'audio' && <div className="ktv-settings-form"><div className="ktv-setting-readonly"><Volume2 aria-hidden="true" /><span><strong>主输出音量</strong><small>正在播放页面可实时调节</small></span><b>{Math.round(volumeDraft)}%</b></div><div className="ktv-setting-readonly"><Mic2 aria-hidden="true" /><span><strong>原唱 / 伴奏</strong><small>按媒体内嵌音轨切换</small></span><b>{audioTracks.length ? audioTracks.length + ' 条' : '自动'}</b></div></div>}{settingsTab === 'room' && <div className="ktv-settings-form"><div className="ktv-diagnostic-list"><div><span>房间服务</span><strong>{connectionText}</strong></div><div><span>房间码</span><strong>{room.joinCode}</strong></div><div><span>队列上限</span><strong>{room.maxQueuedSongsPerGuest} 首/访客</strong></div></div></div>}<div className="ktv-utility-actions"><button type="button" className="ktv-gradient-button" disabled={savingSettings} onClick={() => void saveSettings()}>{savingSettings ? '保存中…' : '保存设置'}</button><button type="button" className="ktv-ghost-button" onClick={() => navigateTo('songs')}>返回电脑点歌</button></div></section> }
  function renderQueuePage() {
    return <div className="ktv-queue-dashboard">
      <section className="ktv-utility-panel ktv-queue-page">
        <div className="ktv-utility-panel-head"><div><span className="ktv-utility-kicker">{queueView === 'waiting' ? 'UP NEXT' : 'HISTORY'}</span><h2>{queueView === 'waiting' ? '点歌队列' : '已唱列表'}</h2><p>{queueView === 'waiting' ? waitingQueue.length + ' 首歌曲等待播放' : '最近 ' + history.length + ' 首，可一键再唱'}</p></div><div className="ktv-queue-head-actions"><button type="button" className="ktv-ghost-button" onClick={() => navigateTo('songs')}>继续点歌</button>{queueView === 'waiting' && <button type="button" className="ktv-danger-button" disabled={pendingControl !== '' || waitingQueue.length === 0} onClick={() => void clearWaitingQueue()}><Trash2 aria-hidden="true" />清空队列</button>}</div></div>
        <div className="ktv-queue-tabs" role="tablist" aria-label="队列视图"><button type="button" role="tab" aria-selected={queueView === 'waiting'} className={queueView === 'waiting' ? 'active' : ''} onClick={() => setQueueView('waiting')}>待唱 {waitingQueue.length}</button><button type="button" role="tab" aria-selected={queueView === 'history'} className={queueView === 'history' ? 'active' : ''} onClick={() => setQueueView('history')}>已唱 {history.length}</button></div>
        {queueView === 'waiting' ? (waitingQueue.length === 0 ? <p className="ktv-empty">队列为空，先去点一首喜欢的歌吧。</p> : <div className="ktv-utility-queue-list">{waitingQueue.map((item, index) => <div className="ktv-utility-queue-row" key={item.id}><span className="ktv-queue-number">{String(index + 1).padStart(2, '0')}</span><div><strong>{item.title}</strong><small>{item.artists || item.requestedByNickname} · {statusLabels[item.status]}</small></div><div className="ktv-queue-row-actions"><button type="button" className="ktv-ghost-button" disabled={pendingControl !== '' || item.status === 'ProbeFailed'} onClick={() => void queueInsert(item)}>插到下一首</button><button type="button" className="ktv-icon-button" aria-label={'移除 ' + item.title} disabled={pendingControl !== ''} onClick={() => void queueRemove(item)}><Trash2 aria-hidden="true" /></button></div></div>)}</div>) : (history.length === 0 ? <p className="ktv-empty">本房间还没有唱完的歌曲。</p> : <div className="ktv-history-list">{history.slice(0, 30).map(item => <div className="ktv-history-row" key={item.id}><div><strong>{item.title}</strong><small>{item.artists || new Date(item.startedAt).toLocaleTimeString()}</small></div><button type="button" className="ktv-icon-button" aria-label={'再唱 ' + item.title} disabled={requestingId !== ''} onClick={() => void requestSong({ songId: item.songId, title: item.title, artists: item.artists, favoritedAt: item.startedAt })}><RotateCcw aria-hidden="true" /></button></div>)}</div>)}
      </section>
    </div>
  }
  function renderUtilityPage() { if (navTarget === 'overview') return <div className="ktv-utility-grid"><section className="ktv-utility-panel ktv-utility-hero"><span className="ktv-utility-kicker">ROOM OVERVIEW</span><h2>今晚想唱什么？</h2><p>房间已准备好，电脑和手机都可以直接点歌。</p><div className="ktv-utility-actions"><button type="button" className="ktv-gradient-button" onClick={() => navigateTo('songs')}>开始点歌</button><button type="button" className="ktv-ghost-button" onClick={() => navigateTo('room')}>查看房间码</button></div></section><section className="ktv-stat-card"><span>正在播放</span><strong>{currentSong?.title ?? '暂无歌曲'}</strong><small>{currentSong?.artists || '等待点歌'}</small></section><section className="ktv-stat-card"><span>接下来播放</span><strong>{waitingQueue.length} 首</strong><small>队列实时同步</small></section><section className="ktv-stat-card"><span>服务状态</span><strong>{connectionText}</strong><small>房间码 {room.joinCode}</small></section></div>; if (navTarget === 'playback') return renderPlaybackPage(); if (navTarget === 'queue') return renderQueuePage(); if (navTarget === 'room') return renderRoomPage(); if (navTarget === 'catalog') return renderCatalogPage(); return renderSettingsPage() }
  const pageMeta = desktopNavMeta[navTarget]
  const miniPlayer = <div className="ktv-mini-bar"><div className="ktv-mini-art"><Disc3 aria-hidden="true" /></div><div><span>{currentSong ? '正在播放' : '等待点歌'}</span><strong>{currentSong?.title ?? '暂无歌曲'}</strong><small>{currentSong?.artists || '选择一首歌开始今晚的歌局'}</small></div><div className="ktv-mini-progress"><span style={{ width: progress + '%' }}></span></div><div className="ktv-mini-actions">{playerControls(true)}<button type="button" className="ktv-mini-queue-link" onClick={() => navigateTo('queue')}>队列 {waitingQueue.length} 首</button></div></div>

  return <div className="ktv-app">
    <div className="ktv-window">
      <aside className="ktv-sidebar">
        <div className="ktv-brand"><span className="ktv-logo"><Music2 aria-hidden="true" /></span><span className="ktv-brand-copy"><strong>AI-KTV</strong><small>STATION 主控</small></span></div>
        <nav className="ktv-nav" aria-label="主控导航">
          <button type="button" className={navTarget === 'overview' ? 'active' : ''} onClick={() => navigateTo('overview')}><Home aria-hidden="true" /><span>总览</span></button>
          <button type="button" className={navTarget === 'playback' ? 'active' : ''} onClick={() => navigateTo('playback')}><Play aria-hidden="true" /><span>正在播放</span></button>
          <button type="button" className={navTarget === 'songs' ? 'active' : ''} onClick={() => navigateTo('songs')}><Search aria-hidden="true" /><span>电脑点歌</span></button>
          <button type="button" className={navTarget === 'queue' ? 'active' : ''} onClick={() => navigateTo('queue')}><ListMusic aria-hidden="true" /><span>点歌队列</span></button>
          <button type="button" className={navTarget === 'catalog' ? 'active' : ''} onClick={() => navigateTo('catalog')}><Library aria-hidden="true" /><span>曲库管理</span></button>
          <button type="button" className={navTarget === 'room' ? 'active' : ''} onClick={() => navigateTo('room')}><QrCode aria-hidden="true" /><span>房间与二维码</span></button>
          <button type="button" className={navTarget === 'settings' ? 'active' : ''} onClick={() => navigateTo('settings')}><Settings aria-hidden="true" /><span>设置与诊断</span></button>
        </nav>
        <div className="ktv-side-status"><strong><span className="ktv-online-dot"></span>{connectionText}</strong><div className="ktv-side-status-copy">队列 {waitingQueue.length} 首 · 房间码 {room.joinCode}</div></div>
      </aside>
      <main className="ktv-main">
        <header className="ktv-header"><div><h1>{pageMeta.title}</h1><p>{pageMeta.subtitle}</p></div><div className="ktv-room"><span className="ktv-room-name">客厅 KTV · {room.joinCode}</span><span className="ktv-room-live">● 房间已开启</span></div></header>
        {notice && <div className={roomRecoveryNeeded ? 'ktv-header-notice recovery' : 'ktv-header-notice'} role={roomRecoveryNeeded ? 'alert' : 'status'}><span>{notice}</span>{roomRecoveryNeeded && <button type="button" onClick={() => void recoverRoom()} disabled={recoveringRoom}>{recoveringRoom ? '正在重新连接…' : '重新连接房间'}</button>}</div>}
        {error && <p className="ktv-header-error" role="alert">{error}</p>}
        {navTarget === 'catalog' && <section className="ktv-utility-panel ktv-catalog-scan-panel"><div className="ktv-utility-panel-head"><div><span className="ktv-utility-kicker">INCREMENTAL CATALOG UPDATE</span><h2>检查新增歌曲</h2><p>后台异步扫描挂载路径；跳过现有固定目录（16年–25年、2008–2015年、歌星分类大全、国语、其它、粤语），日语及以后新建的其他目录会自动纳入。跳过的旧目录不会被遍历、重探测或标为离线。</p></div><RefreshCw aria-hidden="true" /></div><div className="ktv-utility-actions"><button type="button" className="ktv-gradient-button" disabled={startingCatalogScan || catalogScan?.status === 'Pending' || catalogScan?.status === 'Running'} onClick={() => void scanCatalogForNewSongs()}><RefreshCw aria-hidden="true" />{startingCatalogScan || catalogScan?.status === 'Pending' || catalogScan?.status === 'Running' ? '扫描任务运行中…' : '检查新歌曲'}</button>{catalogScan?.status === 'Running' && <button type="button" className="ktv-ghost-button" onClick={() => void cancelCatalogScan()}>取消扫描</button>}</div>{catalogScan && <div className="ktv-catalog-scan-status" role="status" aria-live="polite"><strong>{catalogScan.status === 'Pending' || catalogScan.status === 'Running' ? '后台扫描中' : catalogScan.status === 'Completed' ? '最近一次扫描已完成' : catalogScan.status === 'Cancelled' ? '最近一次扫描已取消' : '最近一次扫描失败'}</strong><span>{catalogScan.phase} · 已遍历 {catalogScan.discoveredFiles} 个路径 · 新增 {catalogScan.updatedFiles} 首 · 已探测 {catalogScan.probedFiles} 首 · 错误 {catalogScan.errorCount} 个</span></div>}</section>}
        {navTarget === 'songs' ? <div className="ktv-layout"><section className="ktv-catalog" aria-label="电脑点歌区">
          <form className="ktv-search" onSubmit={event => submitSearch(event)}>
            <label className="ktv-search-input"><Search aria-hidden="true" /><span className="sr-only">搜索歌曲</span><input type="search" value={searchText} onChange={event => setSearchText(event.target.value)} placeholder="搜索歌名或歌手" /></label>
            <button type="submit" className="primary">搜索歌名和歌手</button>
          </form>
          <div className="ktv-tabs" role="tablist" aria-label="点歌浏览方式">{([['songs', '歌曲'], ['artists', '歌星'], ['language', '语种'], ['style', '风格'], ['favorites', '收藏']] as const).map(([value, label]) => <button type="button" role="tab" aria-selected={view === value} key={value} className={view === value ? 'active' : ''} onClick={() => selectView(value)}>{label}</button>)}</div>
          {filterOptions.length > 0 && <div className="ktv-artist-filters" aria-label="二级筛选">{filterOptions.map(value => {
            const selected = view === 'artists' ? (value === '全部' ? artistGroup === '' : artistGroup === value) : view === 'language' ? (value === '全部' ? language === '' : language === value) : value === '全部' ? style === '' : style === value
            return <button type="button" key={value} className={selected ? 'active' : ''} onClick={() => selectFilter(value)}>{value}</button>
          })}</div>}
          <div className="ktv-section-head"><div className="ktv-section-title">{artistDrilldown && <button type="button" className="ktv-back-button" onClick={returnToArtists}><ArrowLeft aria-hidden="true" />返回歌手列表</button>}<strong>{resultTitle}</strong></div><span>{resultCount}</span></div>
          {view === 'artists' ? <>
            <div className="ktv-artist-grid" aria-label="歌手列表">{artistLoading ? <p className="ktv-empty">正在加载歌手…</p> : artists.length === 0 ? <p className="ktv-empty">该分类下暂无歌手数据</p> : visibleArtists.map(artist => {
              const image = artist.imageUrl ?? artist.avatarUrl
              return <button type="button" className="ktv-artist" key={artist.artistId ?? artist.id ?? artist.name} onClick={() => chooseArtist(artist)}><span className="ktv-avatar" style={{ background: 'linear-gradient(145deg, ' + avatarColor(artist.name) + ', #24133f)' }}><span aria-hidden="true">{artist.name.trim().slice(0, 1)}</span>{image && <img src={image} alt="" onError={event => { event.currentTarget.style.display = 'none' }} />}</span><span>{artist.name}</span><small>{artist.songCount} 首</small></button>
            })}</div>
            {artists.length > artistPageSize && <div className="ktv-pagination ktv-artist-pagination"><button type="button" disabled={artistPage <= 1} onClick={() => setArtistPage(value => Math.max(1, value - 1))}>上一页</button><span>热门歌手 {artistPage} / {artistTotalPages}</span><button type="button" disabled={artistPage >= artistTotalPages} onClick={() => setArtistPage(value => Math.min(artistTotalPages, value + 1))}>下一页</button></div>}
          </> : <>{!artistDrilldown && result?.artists && result.artists.length > 0 && <div className="ktv-search-artists" aria-label="匹配歌手"><strong>热门歌手</strong>{result.artists.map(artist => <button type="button" key={artist.artistId} onClick={() => chooseArtist({ artistId: artist.artistId, name: artist.name, songCount: artist.songCount })}>{artist.name}<small>{artist.songCount} 首</small></button>)}</div>}<div className="ktv-song-list" aria-label="歌曲列表">
            {loading && !result && <p className="ktv-empty">正在搜索曲库…</p>}
            {!loading && songs.length === 0 && <p className="ktv-empty">{submittedText || language || style ? '没有找到歌曲' : '请在上方输入关键词，或切换到歌星浏览'}</p>}
            {songs.map((song, index) => {
              const isFavorite = favorites.some(item => item.songId === song.songId)
              const isQueued = queue.some(item => item.songId === song.songId && !['Completed', 'Skipped', 'Failed'].includes(item.status))
              return <div className="ktv-song-row" key={song.songId}>
                <span className="ktv-song-index">{String((page - 1) * (result?.pageSize || 20) + index + 1).padStart(2, '0')}</span>
                <span className="ktv-song-copy"><button type="button" className="ktv-song-title" onClick={() => showSongVersions(song)}>{song.title}</button><small>{song.artists.split(' / ').map((artist, artistIndex) => <span key={`${song.songId}-${artist}`}>{artistIndex > 0 && ' / '}<button type="button" className="ktv-artist-link" onClick={() => chooseArtist({ name: artist, songCount: 0 })}>{artist}</button></span>)}{('language' in song && song.language) ? ' · ' + song.language : ''}{('category' in song && song.category) ? ' · ' + song.category : ''}</small></span>
                {'quality' in song && song.quality && <span className="ktv-quality">{song.quality}</span>}
                <button type="button" className={isFavorite ? 'ktv-favorite active' : 'ktv-favorite'} aria-label={(isFavorite ? '取消收藏 ' : '收藏 ') + song.title} onClick={() => void toggleDesktopFavorite(song)}><Heart aria-hidden="true" /></button>
                <button type="button" className={isQueued ? 'ktv-request queued' : 'ktv-request'} disabled={requestingId === song.songId || ('availability' in song && song.availability !== 'Available')} onClick={() => void requestSong(song)}>{requestingId === song.songId ? '…' : isQueued ? <><Check aria-hidden="true" />已点</> : '点歌'}</button>
              </div>
            })}
            {view !== 'favorites' && result && result.total > result.pageSize && <div className="ktv-pagination"><button type="button" disabled={loading || page <= 1} onClick={() => setPage(value => Math.max(1, value - 1))}>上一页</button><span>第 {page} / {songTotalPages} 页 · 共 {result.total} 首</span><button type="button" disabled={loading || page >= songTotalPages} onClick={() => setPage(value => Math.min(songTotalPages, value + 1))}>下一页</button></div>}
          </div></>}
        </section></div> : renderUtilityPage()}
        {navTarget === 'songs' && miniPlayer}
      </main>
    </div>
  </div>
}
