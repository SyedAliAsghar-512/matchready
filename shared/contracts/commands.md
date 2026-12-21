# Tauri command & event contract (UI <-> Rust)

All types are in `shared/contracts/types.ts`. Command names are snake_case (Tauri `invoke`).
Arguments are passed as a single camelCase object. Errors are returned as
`{ code: string, message: string }` (Rust `AppError` serialized), never panics.

The UI talks ONLY through `app/src/lib/api.ts`, which calls `invoke`/`listen` inside Tauri and
falls back to a realistic mock implementation (`app/src/lib/mock/*`) in a normal browser
(used for previews and Playwright tests).

## Environment & settings
| command | args | returns |
|---|---|---|
| `get_environment` | – | `Environment` |
| `get_settings` | – | `Settings` |
| `set_settings` | `{ patch: Partial<Settings> }` | `Settings` |
| `delete_my_data` | – | `void` (local history + asks backend to forget installId) |

## Checks
| command | args | returns |
|---|---|---|
| `start_check` | `{ options: CheckOptions }` | `{ checkId: string }` |
| `cancel_check` | `{ checkId }` | `void` |
| `get_check` | `{ checkId }` | `CheckReport` |

Events: `check://progress` → `CheckProgress`; `check://sample` → `LiveSample`
(series: 'router' | 'internet' | 'load-idle' | 'load-down' | 'load-up' | region id);
`check://done` → `CheckReport`; `check://error` → `{ checkId, code, message }`.

## Individual tools
| command | args | returns |
|---|---|---|
| `ping` | `{ target, count, intervalMs, method? }` | `LatencyStats` |
| `trace_route` | `{ target }` | `RouteTrace` (event `trace://hop` → `Hop` as each hop resolves) |
| `region_pings` | `{ regionIds: RegionId[] }` | `RegionPing[]` |
| `run_bufferbloat` | `{ dataSaver }` | `BufferbloatResult` |
| `get_wifi` | – | `WifiScan` |
| `request_location` | – | `{ granted: boolean }` |
| `get_network_info` | – | `{ nat: NatInfo, isp: IspInfo, dns: DnsTiming[], ipv6: Ipv6Status, mtu: MtuResult, vpn: VpnInfo }` |
| `get_router_info` | – | `RouterInfo` |
| `get_busy` | – | `BusyInfo` |
| `get_lan_devices` | – | `LanDevice[]` |
| `get_pc_apps` | – | `AppNetUse[]` |
| `speed_test` | `{ seconds, direction: 'down'\|'up' }` | `{ mbps: number, minMbps: number, medianMbps: number }` |

## Live monitor
| command | args | returns |
|---|---|---|
| `monitor_start` | `{ targetIp, label }` | `{ monitorId }` |
| `monitor_stop` | `{ monitorId }` | `{ stats: LatencyStats, route: RouteTrace \| null }` |
| `show_widget` / `hide_widget` | – | `void` (always-on-top mini window `widget`) |

Events: `monitor://sample` → `LiveSample` (1 Hz).

## Phone test
| command | args | returns |
|---|---|---|
| `phone_session_start` | `{ mode: 'test' \| 'spike-hunter' \| 'room' \| 'upload-screenshot' \| 'upload-capture' }` | `PhoneSession` |
| `phone_session_stop` | – | `void` |

Events: `phone://joined` → `{ device }`; `phone://sample` → `LiveSample`;
`phone://done` → `PhoneTestResult`; `phone://screenshot` → `GamePingReading`;
`phone://capture-received` → `{ bytes, mode: 'match' \| 'server-list' }` (mode `upload-capture`: the file
arrived, analysis starts); `phone://capture` → `CaptureResult` (setup `'phone-capture'`);
`phone://error` → `{ code, message }` (an upload could not be read, e.g. not a .pcap file).

Mode `upload-capture` is Find my server for Android without a cable: the phone records the game's
traffic with PCAPdroid (Settings › Traffic dump → PCAP file, Target app → PUBG MOBILE), then the
phone page lets the user pick the .pcap / .pcapng file and say what it contains ("A TDM match" →
`match`, "The server list, opened twice" → `server-list`).

## Game servers
| command | args | returns |
|---|---|---|
| `get_servers` | `{ regionId? }` | `ServerPing[]` (community list + live ping) |
| `capture_interfaces` | – | `{ name, displayName, kind, suggested: boolean }[]` |
| `capture_start` | `{ mode: 'match' \| 'server-list', interfaceName, setup }` | `{ captureId }` (asks for admin) |
| `capture_stop` | `{ captureId }` | `CaptureResult` |
| `capture_import` | `{ path?: string, base64?: string, mode: 'match' \| 'server-list' }` | `CaptureResult` (setup `'phone-capture'`; a .pcap / .pcapng file chosen on this computer, e.g. from PCAPdroid; no admin needed) |
| `ocr_image` | `{ path?: string, base64?: string }` | `GamePingReading` |
| `read_screen` | – | `GamePingReading` |
| `save_game_reading` | `{ reading: GamePingReading }` | `void` (updates calibration) |
| `sharing_start` | `{ fromInterface, toInterface }` | `{ ok, undoToken, steps?: string[] }` (Windows ICS one-click; macOS returns guided steps) |
| `sharing_stop` | `{ undoToken }` | `void` |

Events: `capture://status` → `{ captureId, seconds, packets, flows }`.

## Reports & history
| command | args | returns |
|---|---|---|
| `history_list` | `{ limit? }` | `{ id, kind, startedAt, score, verdict, ispBrand }[]` |
| `history_get` | `{ id }` | `CheckReport` |
| `history_delete` | `{ id }` | `void` |
| `report_build` | `{ checkIds: string[], options: ReportOptions }` | `{ pdfPath: string, text: string }` |
| `share_card` | `{ checkId }` | `{ pngPath: string }` |
| `open_path` | `{ path }` | `void` |

`ReportOptions = { hideIps: boolean, includeScreenshot: boolean, request: string, accountId?: string, fibreRxDbm?: number, dsl?: { snrDb, attenuationDb, crcErrors }, ticket?: { number, openedAt } }`

## Updates (JS side uses @tauri-apps/plugin-updater directly)
`check()` → `Update | null`; `update.downloadAndInstall()`; `relaunch()`.
