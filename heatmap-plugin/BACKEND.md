# Backend addition: lock session history for dashboard plugins

## What's missing

A dashboard plugin with `user:read` can call `GET /v1/installations/{id}/user/locks`, which returns the user's
locks with the session that is **running now** (`PluginRuntimeService.GetUserLocksAsync` →
`_lockRepository.GetCurrentSessionAsync`). Nothing in the plugin API returns past sessions, so a plugin can't
build a calendar of locked time.

The data already exists: `lock_sessions` has `Start` and `ActualEnd` for every session, and
`ILockRepository.GetSessionHistoryAsync(lockId, limit)` reads it per lock for the app's own
`GET /api/locks/{lockId}/sessions`. It just isn't exposed to plugins, and it's per lock (a dashboard would need one
call per lock, and sessions of deleted locks would be lost either way).

`GET /v1/installations/{id}/lock/logs` doesn't help: it needs a lock installation with `lock:read`, it is capped at
200 entries, and it would mean rebuilding sessions from log text.

Until this lands, Lock Streaks works in **tracking mode**: it records the sessions it sees through
`/user/locks` (when the widget is open, and every 5 minutes in the background) and shows days before the plugin was
added as "not tracked yet". When the endpoint below answers, the plugin switches to it on its own (it treats a 404
without an `RR-PLUGIN` code as "not deployed yet" and checks again every 10 minutes).

## Proposed endpoint

`GET /v1/installations/{id}/user/lock-sessions?since=<ISO 8601>&limit=<n>`

- Scope `user:read`, dashboard installations only (same check as `/user/locks`: `ResolveDashboardAsync`).
- Sessions of the locks the installing user **wears** (`locks.UserId = installer`), newest first.
- `since` defaults to 366 days ago; sessions that ended before it are left out. `limit` defaults to 500, at most 2000.
- Each row: `id`, `lockId`, `lockName`, `start`, `end` (the actual end, `null` while running), `isTestLock`.
- **No `scheduledEnd`**, so nothing about hidden timers can leak; only when the user actually was locked.
- No user ids in the answer, so nothing to pseudonymise.

```json
[
  { "id": "…", "lockId": "…", "lockName": "Weekend lock", "start": "2026-12-11T20:00:00Z", "end": null, "isTestLock": false },
  { "id": "…", "lockId": "…", "lockName": "Daily", "start": "2026-12-09T07:00:00Z", "end": "2026-12-10T06:30:00Z", "isTestLock": false }
]
```

`user:read` is already described to users as "See all of your locks and routines". Suggest widening the text to
"See all of your locks, when you were locked, and your routines." (`PluginScopes.Descriptions`).

## Code (4 small pieces)

### 1. `Core/Models/Plugins/PluginApiModels.cs`

```csharp
/// <summary>One past or running session of a lock the user wears, as dashboard plugins see it.</summary>
public class PluginLockSessionHistoryDto
{
    public required Guid Id { get; set; }
    public required Guid LockId { get; set; }
    public required string LockName { get; set; }
    public required DateTimeOffset Start { get; set; }

    /// <summary>When the session actually ended; null while it runs.</summary>
    public DateTimeOffset? End { get; set; }

    public bool IsTestLock { get; set; }
}
```

### 2. `Core/Interfaces/Repositories/ILockRepository.cs` + `PostgresLockRepository.cs`

```csharp
/// <summary>
///     Sessions of every lock <paramref name="userId" /> wears that were running at or after
///     <paramref name="since" />, newest first. Never includes the scheduled end.
/// </summary>
Task<PluginLockSessionHistoryDto[]> GetUserSessionHistoryAsync(Guid userId, DateTimeOffset since, int limit);
```

```csharp
public async Task<PluginLockSessionHistoryDto[]> GetUserSessionHistoryAsync(Guid userId, DateTimeOffset since,
    int limit)
{
    // A session without an ActualEnd only counts while it is still the lock's current one
    const string query =
        """
        SELECT
            s."Id",
            s."LockId",
            l."Name" AS "LockName",
            s."Start",
            s."ActualEnd" AS "End",
            l."IsTestLock"
        FROM lock_sessions s
        JOIN locks l ON l."Id" = s."LockId"
        WHERE l."UserId" = @UserId
          AND (s."ActualEnd" >= @Since OR (s."ActualEnd" IS NULL AND l."CurrentLockSessionId" = s."Id"))
        ORDER BY s."Start" DESC
        LIMIT @Limit;
        """;

    await using var con = GetConnection();

    var res = await con.QueryAsync<PluginLockSessionHistoryDto>(query, new
    {
        UserId = userId,
        Since = since,
        Limit = limit
    });

    return res.ToArray();
}
```

`lock_sessions("LockId", "Start")` is probably indexed already for `GetSessionHistoryAsync`; worth a quick check.

### 3. `ReachPluginsApi/Services/PluginRuntimeService.cs`

```csharp
private const int DefaultSessionHistoryLimit = 500;
private const int MaxSessionHistoryLimit = 2000;
private static readonly TimeSpan DefaultSessionHistoryWindow = TimeSpan.FromDays(366);

/// <summary>
///     Past and running sessions of the locks the user a dashboard plugin is installed for wears. Needs
///     <c>user:read</c>. Start and actual end only, never the scheduled end.
/// </summary>
public async Task<Result<PluginLockSessionHistoryDto[]>> GetUserLockSessionsAsync(Guid pluginId,
    Guid installationId, DateTimeOffset? since, int? limit)
{
    var access = await ResolveDashboardAsync(pluginId, installationId);

    if (!access.IsSuccess)
        return Fail<PluginLockSessionHistoryDto[]>(access);

    var from = since ?? _timeProvider.GetUtcNow() - DefaultSessionHistoryWindow;
    var sessions = await _lockRepository.GetUserSessionHistoryAsync(access.Value!.InstalledBy, from,
        Math.Clamp(limit ?? DefaultSessionHistoryLimit, 1, MaxSessionHistoryLimit));

    return Result<PluginLockSessionHistoryDto[]>.Success(sessions);
}
```

### 4. `ReachPluginsApi/Controllers/Bot/InstallationsController.cs`

```csharp
[HttpGet("{id:guid}/user/lock-sessions")]
[SwaggerOperation(
    Summary = "Get when the user a dashboard plugin is installed for was locked",
    Description = "Requires the user:read scope and a dashboard installation. Sessions of the locks the user wears " +
                  "that ended at or after `since` (default 366 days ago) or are still running, newest first. " +
                  "`limit` defaults to 500, at most 2000. Each session has its start and actual end (null while " +
                  "running); the scheduled end is never included.",
    OperationId = "GetInstallationUserLockSessions")]
[ProducesResponseType(StatusCodes.Status200OK, Type = typeof(IEnumerable<PluginLockSessionHistoryDto>))]
[ProducesResponseType(StatusCodes.Status400BadRequest, Type = typeof(ServiceError))]
[ProducesResponseType(StatusCodes.Status403Forbidden, Type = typeof(ServiceError))]
[ProducesResponseType(StatusCodes.Status404NotFound, Type = typeof(ServiceError))]
[ProducesResponseType(StatusCodes.Status401Unauthorized)]
public async Task<IActionResult> GetUserLockSessions(Guid id, [FromQuery] DateTimeOffset? since,
    [FromQuery] int? limit)
{
    var result = await _runtimeService.GetUserLockSessionsAsync(PluginId, id, since, limit);

    if (result.IsSuccess)
        return Ok(result.Value);

    return Failure(result);
}
```

### Tests worth adding

In `tests/ReachRestraints.UnitTests/ReachPluginsApi/Services/PluginRuntimeServiceTests.cs`, next to the
`GetUserLocksAsync` tests: a lock installation gets `RR-PLUGIN-015`; missing `user:read` gets `RR-PLUGIN-013`;
the default `since` is 366 days before the fake `TimeProvider`'s now; `limit` is clamped. An integration test for
the SQL: a keyholder's locks aren't returned, an open session that isn't the lock's current one is left out.
