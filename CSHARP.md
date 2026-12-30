# The code in C#

This file is for reading only. Nothing here is built. The app that runs is still the Node/TypeScript one.

Every section shows the same function you already have, first in TypeScript, then in C#. Short notes come after the code.

.NET 8 is used for the C# side. The libraries are built in, so you need no NuGet package.

---

## 1. The data types

TypeScript:

```ts
export type Creds = { port: number; password: string; protocol: string }
export type Champion = { id: number; name: string; alias: string; icon: string }
```

C#:

```csharp
public sealed record LcuCreds(int Port, string Password);

public sealed record Champion(int Id, string Name, string Alias, string Icon);
```

Notes:
- A C# `record` is a simple class that only holds data, like a JS object literal with a fixed shape.
- C# needs the type in front of every name. `Port` is `int`, `Password` is `string`.

---

## 2. Read the lockfile

TypeScript:

```ts
export function readLockfile(): Creds | null {
  for (const path of LOCKFILE_CANDIDATES) {
    try {
      const parts = fs.readFileSync(path, 'utf8').trim().split(':')
      if (parts.length !== 5) continue
      const port = Number(parts[2])
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue
      return { port, password: parts[3], protocol: parts[4] }
    } catch {
      // try the next path
    }
  }
  return null
}
```

C#:

```csharp
public static class Lockfile
{
    private static readonly string[] Paths =
    {
        Environment.GetEnvironmentVariable("LCU_LOCKFILE") ?? "",
        @"C:\Riot Games\League of Legends\lockfile",
        @"C:\Program Files\Riot Games\League of Legends\lockfile",
        "/Applications/League of Legends.app/Contents/LoL/lockfile",
    };

    public static LcuCreds? Read()
    {
        foreach (var path in Paths)
        {
            if (string.IsNullOrWhiteSpace(path)) continue;
            try
            {
                if (!File.Exists(path)) continue;
                var parts = File.ReadAllText(path).Trim().Split(':');
                if (parts.Length != 5) continue;
                if (!int.TryParse(parts[2], out var port)) continue;
                if (port <= 0 || port > 65535) continue;
                return new LcuCreds(port, parts[3]);
            }
            catch (IOException)
            {
                // The client is writing the file. Try the next path.
            }
        }
        return null;
    }
}
```

Notes:
- `Creds | null` becomes `LcuCreds?`. The `?` means "this can be null".
- `try { } catch { }` in JS becomes `try { } catch (IOException) { }` in C#. C# also has a `finally` block, which runs in both cases.
- `continue` means the same thing in both languages.

---

## 3. Call the client (one HTTPS request)

TypeScript:

```ts
function rawRequest(creds, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = https.request({ host: '127.0.0.1', port: creds.port, path, method,
      rejectUnauthorized: false, headers: { Authorization: BASIC(creds.password) } },
      (res) => { /* collect chunks, then resolve */ })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}
```

C#:

```csharp
public sealed class LcuError : Exception
{
    public int Status { get; }
    public LcuError(string message, int status) : base(message) => Status = status;
}

public sealed class Lcu
{
    private readonly HttpClient _http;

    public Lcu()
    {
        // The client has its own certificate. Accept it, like rejectUnauthorized: false.
        var handler = new HttpClientHandler
        {
            ServerCertificateCustomValidationCallback = (_, _, _, _) => true,
        };
        _http = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(8) };
    }

    private static HttpRequestMessage Build(string method, LcuCreds creds, string path, string? json)
    {
        var request = new HttpRequestMessage(new HttpMethod(method), $"https://127.0.0.1:{creds.Port}{path}");
        var basic = Convert.ToBase64String(Encoding.UTF8.GetBytes($"riot:{creds.Password}"));
        request.Headers.Authorization = new AuthenticationHeaderValue("Basic", basic);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        if (json is not null)
            request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        return request;
    }

    public async Task<string> Send(string method, string path, string? json = null)
    {
        var creds = Lockfile.Read() ?? throw new LcuError("League client is not open (lockfile not found)", 503);
        using var request = Build(method, creds, path, json);
        using var response = await _http.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();

        if (!response.IsSuccessStatusCode)
            throw new LcuError(ShortMessage(text), (int)response.StatusCode);
        return text;
    }

    public async Task<T?> Get<T>(string path)
    {
        var text = await Send("GET", path);
        return string.IsNullOrWhiteSpace(text) ? default : JsonSerializer.Deserialize<T>(text);
    }

    public Task Post(string path, object? body = null) => Send("POST", path, body is null ? null : JsonSerializer.Serialize(body));
    public Task Patch(string path, object? body = null) => Send("PATCH", path, body is null ? null : JsonSerializer.Serialize(body));
    public Task Put(string path, object? body = null) => Send("PUT", path, body is null ? null : JsonSerializer.Serialize(body));
    public Task Delete(string path) => Send("DELETE", path);

    private static string ShortMessage(string body) => body.Trim();
}
```

Notes:
- JS uses a `Promise` and callbacks. C# uses `async` and `await`. An `async Task<T>` method is the C# promise.
- `await` does not block the program. Other work runs while the request is in flight. It is the same idea as `.then`.
- `using` closes the request and the response when the method ends. In JS you call `req.end()` and the socket closes itself.
- `?? throw` means: if the left side is null, throw. In JS you would write `if (!creds) throw ...`.

---

## 4. Get a picture from the client

TypeScript:

```ts
export async function getAsset(path: string): Promise<{ body: Buffer; contentType: string }> {
  const creds = readLockfile()
  ...
  return { body: Buffer.concat(chunks), contentType: res.headers['content-type'] }
}
```

C#:

```csharp
public async Task<(byte[] Body, string ContentType)> GetAsset(string path)
{
    var creds = Lockfile.Read() ?? throw new LcuError("League client is not open", 503);
    using var request = Build("GET", creds, path, null);
    using var response = await _http.SendAsync(request);
    if (!response.IsSuccessStatusCode)
        throw new LcuError($"Asset not found: {path}", (int)response.StatusCode);

    var bytes = await response.Content.ReadAsByteArrayAsync();
    var type = response.Content.Headers.ContentType?.MediaType ?? "application/octet-stream";
    return (bytes, type);
}
```

Notes:
- `Buffer` in Node is `byte[]` in C#. Both are raw bytes.
- The C# version returns two values in one tuple. In JS you return an object `{ body, contentType }`.

---

## 5. Listen for client events

TypeScript:

```ts
class LcuEvents {
  private connect() {
    const socket = new WebSocket(`wss://127.0.0.1:${creds.port}/`, { headers: { Authorization: BASIC(creds.password) } })
    socket.on('open', () => socket.send(JSON.stringify([5, 'OnJsonApiEvent'])))
    socket.on('message', (data) => { /* parse [8, name, event], call onEvent(event.uri) */ })
    socket.on('close', () => this.scheduleReconnect(2000))
  }
}
```

C#:

```csharp
public sealed class LcuEvents
{
    private readonly Func<string, Task> _onEvent;
    public LcuEvents(Func<string, Task> onEvent) => _onEvent = onEvent;

    public async Task Run(CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            var creds = Lockfile.Read();
            if (creds is null) { await Task.Delay(4000, stop); continue; }

            using var socket = new ClientWebSocket();
            socket.Options.RemoteCertificateValidationCallback = (_, _, _, _) => true;
            socket.Options.SetRequestHeader("Authorization", Basic(creds.Password));

            try
            {
                await socket.ConnectAsync(new Uri($"wss://127.0.0.1:{creds.Port}/"), stop);

                var subscribe = Encoding.UTF8.GetBytes("[5,\"OnJsonApiEvent\"]");
                await socket.SendAsync(subscribe, WebSocketMessageType.Text, true, stop);

                var buffer = new byte[16 * 1024];
                while (socket.State == WebSocketState.Open)
                {
                    var result = await socket.ReceiveAsync(buffer, stop);
                    var text = Encoding.UTF8.GetString(buffer, 0, result.Count);

                    using var frame = JsonDocument.Parse(text);
                    var root = frame.RootElement;
                    if (root.ValueKind == JsonValueKind.Array && root.GetArrayLength() >= 3 && root[0].GetInt32() == 8)
                    {
                        var uri = root[2].GetProperty("uri").GetString();
                        if (uri is not null) await _onEvent(uri);
                    }
                }
            }
            catch (Exception)
            {
                // Client closed or restarted. Try again in a moment.
            }

            await Task.Delay(2000, stop);
        }
    }
}
```

Notes:
- `socket.on('message', ...)` becomes a `while` loop with `await ReceiveAsync`. In C# you pull each message. In JS the library pushes it to your callback.
- `JSON.parse` becomes `JsonDocument.Parse`. `root[2].GetProperty("uri")` is `frame[2].uri`.
- `setTimeout(reconnect)` becomes `await Task.Delay(2000)`. The `while` loop is the reconnect logic.

---

## 6. Build the state object

TypeScript:

```ts
export async function buildSnapshot(): Promise<Snapshot> {
  const champions = await getChampions().catch(() => [])
  const phase = await tryGet<string>('/lol-gameflow/v1/gameflow-phase')
  const [session, pages, currentPage] = await Promise.all([
    tryGet('/lol-champ-select/v1/session'),
    tryGet('/lol-perks/v1/pages'),
    tryGet('/lol-perks/v1/currentpage'),
  ])
  ...
}
```

C#:

```csharp
public sealed class Snapshot
{
    public bool Connected { get; set; }
    public string? Error { get; set; }
    public string Phase { get; set; } = "None";
    public string SummonerName { get; set; } = "";
    public ReadyCheck? ReadyCheck { get; set; }
    public ChampSelect? ChampSelect { get; set; }
    public List<RunePage> Pages { get; set; } = new();
    public List<Champion> Champions { get; set; } = new();
}

public sealed class StateBuilder
{
    private readonly Lcu _lcu;

    public async Task<Snapshot> Build()
    {
        var champions = await Safe(() => GetChampions());
        var phase = await Safe(() => _lcu.Get<string>("/lol-gameflow/v1/gameflow-phase"));

        // Run all three requests at the same time, like Promise.all.
        var sessionTask = Safe(() => _lcu.Get<SessionDto>("/lol-champ-select/v1/session"));
        var pagesTask = Safe(() => _lcu.Get<List<RunePageDto>>("/lol-perks/v1/pages"));
        var currentTask = Safe(() => _lcu.Get<CurrentPageDto>("/lol-perks/v1/currentpage"));

        await Task.WhenAll(sessionTask, pagesTask, currentTask);
        var session = sessionTask.Result;
        var pages = pagesTask.Result;
        var currentPage = currentTask.Result;

        var snapshot = new Snapshot
        {
            Connected = true,
            Phase = phase ?? "None",
            Pages = (pages ?? new()).Select(p => new RunePage(p.Id, p.Name, p.Current)).ToList(),
            Champions = champions,
        };

        if (session is not null) snapshot.ChampSelect = MapDraft(session, champions);
        return snapshot;
    }

    private static async Task<T?> Safe<T>(Func<Task<T?>> call)
    {
        try { return await call(); } catch { return default; }
    }
}
```

Notes:
- `Promise.all` becomes `Task.WhenAll`. Both send the requests at the same time and wait for all of them.
- `.catch(() => [])` becomes `Safe(() => ...)`, a small helper that returns null on error.
- `pages.map(p => ...)` becomes `(pages ?? new()).Select(p => ...).ToList()`.

---

## 7. Serve a route

TypeScript:

```ts
app.post('/api/action', handler(async (req) => {
  const championId = Number(req.body?.championId)
  ...
}))
```

C# (ASP.NET minimal API, .NET 8):

```csharp
var builder = WebApplication.CreateBuilder(args);
builder.Services.AddSingleton<Lcu>();
builder.Services.AddSingleton<StateBuilder>();
var app = builder.Build();

app.UseDefaultFiles();
app.UseStaticFiles();          // serves public/index.html and the other page files

app.MapGet("/api/state", (StateBuilder state) => Results.Json(state.Current));

app.MapPost("/api/ready/accept", async (Lcu lcu) =>
    await lcu.Post("/lol-matchmaking/v1/ready-check/accept") is var _ ? Results.Ok(new { ok = true }) : Results.Ok());

app.MapPost("/api/action", async (Lcu lcu, ActionBody body) =>
{
    if (body.ChampionId <= 0) return Results.BadRequest(new { error = "championId is required" });

    var session = await lcu.Get<SessionDto>("/lol-champ-select/v1/session");
    var action = session?.Actions.SelectMany(a => a).FirstOrDefault(a => a.ActorCellId == session.LocalPlayerCellId && a.IsInProgress);
    if (action is null) return Results.BadRequest(new { error = "You have no pick or ban to do right now" });

    await lcu.Patch($"/lol-champ-select/v1/session/actions/{action.Id}", new { championId = body.ChampionId });
    if (body.Complete) await lcu.Post($"/lol-champ-select/v1/session/actions/{action.Id}/complete");
    return Results.Ok(new { ok = true, actionId = action.Id, completed = body.Complete });
});

app.Run($"http://{host}:{port}");

public sealed record ActionBody(int ChampionId, bool Complete);
```

Notes:
- Express middleware and `handler(...)` wrapper become `MapGet` and `MapPost`. The body is read for you: `ActionBody body`.
- `req.body?.championId` becomes `body.ChampionId`. You give the body a class, and ASP.NET fills it from the JSON.
- The error wrapper you wrote by hand (`handler`) is replaced by `try`/middleware in C#. A thrown `LcuError` can be caught in one place with `app.UseExceptionHandler`.

---

## 8. Send state to the phone (WebSocket server)

TypeScript:

```ts
const wss = new WebSocketServer({ server, path: '/ws' })
function broadcast(data: string) {
  for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) client.send(data)
}
```

C#:

```csharp
var clients = new List<WebSocket>();
var gate = new object();

async Task Broadcast(string json)
{
    var bytes = Encoding.UTF8.GetBytes(json);
    List<WebSocket> snapshotOfClients;
    lock (gate) snapshotOfClients = clients.ToList();

    foreach (var client in snapshotOfClients)
    {
        if (client.State != WebSocketState.Open) continue;
        try
        {
            await client.SendAsync(bytes, WebSocketMessageType.Text, true, CancellationToken.None);
        }
        catch
        {
            lock (gate) clients.Remove(client);
        }
    }
}
```

Notes:
- `for (const client of wss.clients)` becomes `foreach (var client in ...)`.
- `lock (gate)` stops two threads from changing the list at the same time. Node has no threads, so you never needed it before.
- A connection is accepted with `app.UseWebSockets()`, then `context.WebSockets.AcceptWebSocketAsync()`.

---

## 9. Only send when the data changed

TypeScript:

```ts
const json = JSON.stringify(snapshot)
if (json !== lastJson) {
  lastJson = json
  broadcast(json)
}
```

C#:

```csharp
var json = JsonSerializer.Serialize(snapshot, JsonOptions);
if (json != _lastJson)
{
    _lastJson = json;
    await Broadcast(json);
}
```

Notes:
- Identical idea. String compare of the whole state. A phone gets a message only when something real changed.
- This is why the app is cheap on the network. In the draft, a change is one small JSON message, often under 2 KB.

---

## 10. Call the server from the page

This part runs in the browser, so there is no C# version of it.

TypeScript (in `public/app.js`):

```js
const res = await fetch('/api/action', { method: 'POST', body: JSON.stringify({ championId }) })
```

If you ever write a C# desktop client for the same server, the same call is:

```csharp
using var http = new HttpClient { BaseAddress = new Uri("http://192.168.1.20:3001") };
await http.PostAsJsonAsync("/api/action", new { championId = 103 });
```

---

## 11. ARAM bench, reroll and a full rune page

The phone got three new powers. They are plain client calls, so the C# version is the same shape.

Read the mode first. The client tells you the map and the queue:

TypeScript:

```ts
const gameflow = await lcu.get<any>('/lol-gameflow/v1/session')
const gameMode: string = gameflow?.map?.gameMode ?? 'CLASSIC'
const queueId = Number(gameflow?.gameData?.queue?.id ?? 0)
const isMayhem = [2400, 2401, 2403, 2405, 3240, 3270].includes(queueId) || gameMode === 'KIWI'
const isAram = isMayhem || gameMode === 'ARAM' || Number(gameflow?.map?.id) === 12
```

C#:

```csharp
var gameflow = await lcu.GetAsync<JsonElement>("/lol-gameflow/v1/session");
string gameMode = gameflow.TryGetProperty("map", out var map)
    ? map.GetProperty("gameMode").GetString() ?? "CLASSIC" : "CLASSIC";
int queueId = gameflow.GetProperty("gameData").GetProperty("queue").GetProperty("id").GetInt32();
int[] mayhemQueues = { 2400, 2401, 2403, 2405, 3240, 3270 };
bool isMayhem = mayhemQueues.Contains(queueId) || gameMode == "KIWI";
bool isAram = isMayhem || gameMode == "ARAM";
```

Take a champion from the bench (ARAM):

```ts
await lcu.post(`/lol-champ-select/v1/session/bench/swap/${championId}`)
```

```csharp
await lcu.PostAsync($"/lol-champ-select/v1/session/bench/swap/{championId}");
```

Reroll your random champion (ARAM):

```ts
await lcu.post('/lol-champ-select/v1/session/my-selection/reroll')
```

```csharp
await lcu.PostAsync("/lol-champ-select/v1/session/my-selection/reroll");
```

The bench list comes from the session, in `benchChampions`. Each item has `championId` and `isPriority`.

ARAM has no champion rerolls since patch 25.13. The game gives each player two champion
cards, and a third card is rare (the "Blessed Card"). Your own card is your champion in
`myTeam`; the cards you do not take are in `benchChampions`. A tap on a card is the bench
swap call above. The reroll path still answers, but the client has no reroll for the
champion, so do not show a Reroll button in ARAM.

Make a full rune page and make it active:

TypeScript:

```ts
const page = await lcu.post<any>('/lol-perks/v1/pages', {
  name: 'Phone runes',
  primaryStyleId: 8000,
  subStyleId: 8100,
  selectedPerkIds: [8005, 9101, 9104, 8014, 8126, 8137, 5008, 5010, 5011],
  current: true,
})
```

C#:

```csharp
var page = await lcu.PostAsync<JsonElement>("/lol-perks/v1/pages", new
{
    name = "Phone runes",
    primaryStyleId = 8000,
    subStyleId = 8100,
    selectedPerkIds = new[] { 8005, 9101, 9104, 8014, 8126, 8137, 5008, 5010, 5011 },
    current = true,
});
```

Notes:
- The 9 ids go in order: keystone, the three runes of the main tree, the two runes of the other tree, then the three stat shards.
- The rune trees, the runes and their pictures all come from the client: `/lol-game-data/assets/v1/perkstyles.json` has the trees and the slots, `/lol-perks/v1/perks` has the names and icons.
- A page made this way takes a page slot. Delete the old one with `DELETE /lol-perks/v1/pages/{id}` before you make the next one.
- To edit a page that already exists, send the same body with `PUT /lol-perks/v1/pages/{id}` instead of `POST`. This updates that page in place and uses no new slot. Set it active afterwards with `PUT /lol-perks/v1/currentpage`.
- In ARAM: Mayhem the client ignores runes, so the phone hides the rune card.
- The client's own recommendations come from `GET /lol-perks/v1/recommended-pages/champion/{championId}/position/{position}/map/{mapId}`. The reply is a list of pages with `name`, `primaryPerkStyleId`, `secondaryPerkStyleId`, `selectedPerkIds` and `summonerSpellIds`. An older client answers `GET /lol-perks/v1/recommended-pages-position/champion/{championId}` instead. There is no call that applies a recommendation, so build a page from those 9 ids (the two notes above).

---

## 12. The party (lobby) and swap directions

The party comes from the client's own lobby call. It works in the lobby, before the queue.

TypeScript:

```ts
const lobby = await lcu.get<any>('/lol-lobby/v2/lobby')
// lobby.gameConfig.queueId, lobby.gameConfig.gameMode, lobby.gameConfig.maxLobbySize
// lobby.members[].summonerId, summonerLevel, summonerIconId, isLeader, ready
// lobby.localMember.puuid tells you which member is you

// The member list has no name and no icon picture, so ask for each member:
const me = await lcu.get<any>(`/lol-summoner/v1/summoners/${summonerId}`)
// me.gameName + me.tagLine, me.summonerLevel, me.profileIconId
```

C#:

```csharp
var lobby = await lcu.GetAsync<JsonElement>("/lol-lobby/v2/lobby");
var queueId = lobby.GetProperty("gameConfig").GetProperty("queueId").GetInt32();
var maxSize = lobby.GetProperty("gameConfig").GetProperty("maxLobbySize").GetInt32();
var myPuuid = lobby.GetProperty("localMember").GetProperty("puuid").GetString();

foreach (var member in lobby.GetProperty("members").EnumerateArray())
{
    var summonerId = member.GetProperty("summonerId").GetInt64();
    var isMe = member.GetProperty("puuid").GetString() == myPuuid;
    var summoner = await lcu.GetAsync<JsonElement>($"/lol-summoner/v1/summoners/{summonerId}");
    var name = summoner.GetProperty("gameName").GetString() + "#" + summoner.GetProperty("tagLine").GetString();
    var level = summoner.GetProperty("summonerLevel").GetInt32();
    var iconId = summoner.GetProperty("profileIconId").GetInt32();
    Console.WriteLine($"{name} - level {level} - icon {iconId} - {(isMe ? "you" : "")}");
}
```

The icon picture is an asset: `/lol-game-data/assets/v1/profile-icons/{iconId}.jpg`.

### Who asked for the swap

A swap has a `state`. The state tells you the direction:

- `RECEIVED`: the other player asked you. Show Accept and No.
- `SENT`: you asked them. Show Cancel and a waiting text.
- `AVAILABLE` or `BUSY`: no request yet. Tapping the teammate asks for it.
- `INVALID`: the client says no. Show nothing.

The phone showed Accept for every row before. That was the bug: an `AVAILABLE` row is only a chance to ask, not a request.

The path also changed in the client. A champion swap is now under `champion-swaps`:

```ts
// request, accept, decline or cancel
await lcu.post(`/lol-champ-select/v1/session/champion-swaps/${id}/${op}`)
await lcu.post(`/lol-champ-select/v1/session/position-swaps/${id}/${op}`)
```

```csharp
await lcu.PostAsync($"/lol-champ-select/v1/session/champion-swaps/{id}/{op}");
await lcu.PostAsync($"/lol-champ-select/v1/session/position-swaps/{id}/{op}");
```

### Pick order swaps

The client has a separate call for the order of picks. It is not `position-swaps`.
`position-swaps` changes lanes only.

```ts
// list: [{ cellId, id, state }], also in the session as pickOrderSwaps
const swaps = await lcu.get<any>('/lol-champ-select/v1/session/pick-order-swaps')
// request: {id} is the other player's cellId
await lcu.post(`/lol-champ-select/v1/session/pick-order-swaps/${cellId}/request`)
// accept, decline, cancel: {id} is the swap id from the list
await lcu.post(`/lol-champ-select/v1/session/pick-order-swaps/${swapId}/${op}`)
```

```csharp
var swaps = await lcu.GetAsync<JsonElement>("/lol-champ-select/v1/session/pick-order-swaps");
await lcu.PostAsync($"/lol-champ-select/v1/session/pick-order-swaps/{cellId}/request");
await lcu.PostAsync($"/lol-champ-select/v1/session/pick-order-swaps/{swapId}/{op}");
```

Notes:
- Send no body. The docs list no body for these calls.
- Live client check (patch of Dec 2026, `GET /help`): these calls exist:
  `GetLolChampSelectV1SessionPickOrderSwaps`, `GetLolChampSelectV1SessionPickOrderSwapsById`,
  `PostLolChampSelectV1SessionPickOrderSwapsByIdRequest` and the same for
  `Accept`, `Decline`, `Cancel`.
- `request` needs the swap row from `pickOrderSwaps` that has the target `cellId`.
  The app tries the row `id` first, then `cellId`, because the live id is not
  checked in a real draft yet.
- The `state` names for this call are not checked in a live draft yet.
- Pick order swaps are open in planning, in bans, and in picks until your own
  pick is locked. The app hides the Order button after your pick is done.

The Find match button:

```ts
await lcu.post('/lol-lobby/v2/lobby/matchmaking/search') // start the search
await lcu.del('/lol-lobby/v2/lobby/matchmaking/search') // stop it
const state = await lcu.get<any>('/lol-lobby/v2/lobby/matchmaking/search-state')
// state.searchState is 'Searching' while the client looks for a game
```

```csharp
await lcu.PostAsync("/lol-lobby/v2/lobby/matchmaking/search");
await lcu.DeleteAsync("/lol-lobby/v2/lobby/matchmaking/search");
var state = await lcu.GetAsync<JsonElement>("/lol-lobby/v2/lobby/matchmaking/search-state");
var searching = state.GetProperty("searchState").GetString() == "Searching";
```

Notes:
- Only the party leader can start the search. `localMember.allowedStartActivity` tells you if you are allowed.
- Older clients name these `trades` and `swaps`. The app tries the new name, then the old one on a 404.
- A lane swap is a `position-swaps` row, a champion swap is a `champion-swaps` row. Both list a `cellId`, so you find the teammate in `myTeam` with the same `cellId`.

---

## 13. Invites and mode switch

### Accept an invite

```ts
// no body; an empty answer means it worked
await lcu.post(`/lol-lobby/v2/received-invitations/${invitationId}/accept`)
await lcu.post(`/lol-lobby/v2/received-invitations/${invitationId}/decline`)
const lobby = await lcu.get<any>('/lol-lobby/v2/lobby') // check the new lobby
```

```csharp
await lcu.PostAsync($"/lol-lobby/v2/received-invitations/{invitationId}/accept");
await lcu.PostAsync($"/lol-lobby/v2/received-invitations/{invitationId}/decline");
var lobby = await lcu.GetAsync<JsonElement>("/lol-lobby/v2/lobby");
```

Notes:
- Do not leave the old lobby first. Send the accept, then check the lobby.
- Known client error codes: `PARTY_SIZE_LIMIT` (party full),
  `INVALID_ROLE_TRANSITION` (not allowed from your current state),
  `INVALID_WHILE_PARTY_IN_ACTION` (party is searching), `INVALID_GAME_VERSION`.
  Show the client text as it is. Do not guess other error strings.

### Pick a queue

```ts
const queues = await lcu.get<any[]>('/lol-game-queues/v1/queues')
const usable = queues.filter((q) => q.queueAvailability === 'Available')
const ok = usable.find((q) => q.id === queueId && q.allowablePremadeSizes.includes(partySize))
// phase must be 'None' or 'Lobby'; otherwise refuse
const phase = await lcu.get<string>('/lol-gameflow/v1/gameflow-phase')
// stop a running search before a change
await lcu.del('/lol-lobby/v2/lobby/matchmaking/search')
await lcu.del('/lol-lobby/v2/lobby')
await lcu.post('/lol-lobby/v2/lobby', { queueId })
```

```csharp
var queues = await lcu.GetAsync<List<JsonElement>>("/lol-game-queues/v1/queues");
bool ok = queues.Any(q =>
    q.GetProperty("id").GetInt32() == queueId &&
    q.GetProperty("queueAvailability").GetString() == "Available" &&
    q.GetProperty("allowablePremadeSizes").EnumerateArray().Any(s => s.GetInt32() == partySize));
var phase = await lcu.GetAsync<string>("/lol-gameflow/v1/gameflow-phase");
bool canSwitch = phase is "None" or "Lobby";
```

Notes:
- `queueAvailability` has three known values: `Available`, `PlatformDisabled`,
  `DoesntMeetRequirements`.
- `allowablePremadeSizes` is the full list of allowed party sizes. Queue 440
  Flex is `[1,2,3,5]`, so a party of 4 is not allowed.
- Do not make a queue list by hand. Read it from the client.
- Allow a mode switch only in `None` and `Lobby`, and check the phase again
  right before the call.

---

## The short version of the design

1. Read `lockfile` to get the port and password of the client.
2. One `HttpClient` with a certificate check that says "OK" for the local client.
3. One WebSocket to the client, so events arrive at once. Plus a 1.5 s poll as a safety net.
4. One state object, built from the client, cached, and compared as text.
5. Send the state to the phone only when the text changed.
6. The phone only sends small commands back. The server does all client calls.
