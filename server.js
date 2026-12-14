const express = require("express");
const session = require("express-session");
const SQLiteStoreFactory = require("connect-sqlite3");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const path = require("path");
const fs = require("fs");
require("dotenv").config?.();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const STARTING_BALANCE = Number(process.env.STARTING_BALANCE || 10000);
const TICK_INTERVAL_MS = Math.max(30000, Number(process.env.TICK_INTERVAL_MS || 120000));
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || "development-only-change-me";

const dataDir = process.env.DATA_DIR || path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, "tradex.sqlite"));
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 username TEXT UNIQUE NOT NULL COLLATE NOCASE,
 password_hash TEXT NOT NULL,
 balance REAL NOT NULL,
 is_admin INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS stocks (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, symbol TEXT NOT NULL,
 price REAL NOT NULL, previous REAL NOT NULL, volatility REAL NOT NULL,
 trend REAL NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS stock_candles (
 id INTEGER PRIMARY KEY AUTOINCREMENT, stock_id TEXT NOT NULL,
 open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(stock_id) REFERENCES stocks(id)
);
CREATE INDEX IF NOT EXISTS idx_stock_candles_stock_id ON stock_candles(stock_id, id);
CREATE TABLE IF NOT EXISTS holdings (
 user_id INTEGER NOT NULL, stock_id TEXT NOT NULL, quantity REAL NOT NULL DEFAULT 0,
 PRIMARY KEY(user_id, stock_id),
 FOREIGN KEY(user_id) REFERENCES users(id), FOREIGN KEY(stock_id) REFERENCES stocks(id)
);
CREATE TABLE IF NOT EXISTS scenarios (
 id TEXT PRIMARY KEY, title TEXT NOT NULL, difficulty TEXT NOT NULL,
 description TEXT NOT NULL, entry_fee REAL NOT NULL, reward REAL NOT NULL,
 pattern TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS scenario_runs (
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
 scenario_id TEXT NOT NULL, step INTEGER NOT NULL DEFAULT 0,
 cash REAL NOT NULL, shares REAL NOT NULL DEFAULT 0, price REAL NOT NULL,
 path TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS transactions (
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
 kind TEXT NOT NULL, details TEXT NOT NULL, amount REAL NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

const seedStocks = [
 ["aurora","Aurora Technologies","AUR",124.50,0.018,0.0015],
 ["voltix","Voltix Energy","VTX",78.20,0.024,0.0008],
 ["nexora","Nexora Systems","NXR",206.80,0.015,0.0010],
 ["atlas","Atlas Mobility","ATL",92.40,0.020,-0.0004],
 ["verdant","Verdant Foods","VRD",54.70,0.012,0.0003],
 ["quantum","Quantum Robotics","QRM",318.60,0.032,0.0012],
 ["harbor","Harbor Logistics","HBR",43.90,0.014,-0.0002],
 ["lumen","Lumen Media","LMN",111.30,0.021,0.0005],
 ["cobalt","Cobalt Materials","CBT",67.80,0.019,-0.0006],
 ["pioneer","Pioneer Health","PNR",156.20,0.013,0.0002],
 ["orbit","Orbit Travel","ORB",36.50,0.027,0.0001],
 ["summit","Summit Retail","SMT",88.10,0.016,-0.0001]
];
const insertStock = db.prepare("INSERT OR IGNORE INTO stocks (id,name,symbol,price,previous,volatility,trend) VALUES (?,?,?,?,?,?,?)");
for (const s of seedStocks) insertStock.run(s[0],s[1],s[2],s[3],s[3],s[4],s[5]);
// Give every fictional stock a small persisted candle history on first startup.
const candleCount = db.prepare("SELECT COUNT(*) AS n FROM stock_candles WHERE stock_id=?");
const addCandle = db.prepare("INSERT INTO stock_candles(stock_id,open,high,low,close) VALUES(?,?,?,?,?)");
for (const stock of db.prepare("SELECT * FROM stocks").all()) {
  if (candleCount.get(stock.id).n) continue;
  let price = stock.price * 0.94;
  for (let i=0; i<30; i++) {
    const open = price;
    const close = Math.max(1, open * (1 + (Math.random()-0.48) * stock.volatility * 1.8 + stock.trend * 0.15));
    const high = Math.max(open,close) * (1 + Math.random()*stock.volatility*0.35);
    const low = Math.min(open,close) * (1 - Math.random()*stock.volatility*0.35);
    addCandle.run(stock.id,round(open),round(high),round(low),round(close));
    price = close;
  }
}

const scenarioSeeds = [
 ["s_easy_up","The Quiet Breakout","Beginner","A clear upward structure with small pullbacks.",250,180,JSON.stringify([100,101,100.8,102,102.6,103.4,104.2,105.3])],
 ["s_easy_down","The Slow Slide","Beginner","A clear downward structure. Patience matters.",250,180,JSON.stringify([100,99.4,99.8,98.7,98.1,97.3,96.8,95.9])],
 ["s_mid_turn","The Trend Reversal","Intermediate","A direction change is forming, but it is not immediate.",500,420,JSON.stringify([100,99.5,98.9,99.2,99.8,100.4,100.1,101.2])],
 ["s_mid_chop","Choppy Momentum","Intermediate","Mixed candles make the next move less obvious.",500,420,JSON.stringify([100,100.8,99.9,100.5,99.7,100.9,100.4,101.1])],
 ["s_hard_noise","Hidden Direction","Hard","Small mixed moves conceal a weak developing trend.",750,700,JSON.stringify([100,100.4,99.8,100.2,99.7,100.5,100.1,100.8])],
 ["s_hard_fake","The False Start","Hard","An early move fails before the larger move appears.",750,700,JSON.stringify([100,101.1,101.5,100.6,99.9,99.4,98.8,98.2])]
];
const insertScenario = db.prepare("INSERT OR IGNORE INTO scenarios (id,title,difficulty,description,entry_fee,reward,pattern) VALUES (?,?,?,?,?,?,?)");
for (const s of scenarioSeeds) insertScenario.run(...s);

const adminExists = db.prepare("SELECT id FROM users WHERE username=?").get(ADMIN_USERNAME);
if (!adminExists && ADMIN_PASSWORD) {
  const hash = bcrypt.hashSync(ADMIN_PASSWORD, 12);
  db.prepare("INSERT INTO users (username,password_hash,balance,is_admin) VALUES (?,?,?,1)")
    .run(ADMIN_USERNAME, hash, STARTING_BALANCE);
}

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "30kb" }));
const SQLiteStore = SQLiteStoreFactory(session);
app.use(session({
  store: new SQLiteStore({ db: "sessions.sqlite", dir: dataDir }),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 1000 * 60 * 60 * 24 * 14 }
}));
app.use("/api/", rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false }));

const getUser = req => req.session.userId ? db.prepare("SELECT id,username,balance,is_admin FROM users WHERE id=?").get(req.session.userId) : null;
const requireAuth = (req,res,next) => { const u=getUser(req); if(!u) return res.status(401).json({error:"Please log in."}); req.user=u; next(); };
const requireAdmin = (req,res,next) => { if(!req.user?.is_admin) return res.status(403).json({error:"Admin access only."}); next(); };
const record = (uid,kind,details,amount) => db.prepare("INSERT INTO transactions(user_id,kind,details,amount) VALUES(?,?,?,?)").run(uid,kind,details,amount);
const round = n => Math.round(n*100)/100;

app.post("/api/register", rateLimit({windowMs:15*60*1000,limit:8}), async (req,res) => {
  const username=String(req.body.username||"").trim();
  const password=String(req.body.password||"");
  if(!/^[a-zA-Z0-9_]{3,18}$/.test(username)) return res.status(400).json({error:"Username must be 3–18 letters, numbers or underscores."});
  if(password.length<10 || password.length>100) return res.status(400).json({error:"Password must be at least 10 characters."});
  try {
    const hash=await bcrypt.hash(password,12);
    const info=db.prepare("INSERT INTO users(username,password_hash,balance) VALUES(?,?,?)").run(username,hash,STARTING_BALANCE);
    req.session.userId=info.lastInsertRowid;
    res.json({ok:true});
  } catch(e) { res.status(409).json({error:"That username is already taken."}); }
});
app.post("/api/login", rateLimit({windowMs:15*60*1000,limit:12}), async (req,res) => {
  const u=db.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE").get(String(req.body.username||"").trim());
  if(!u || !(await bcrypt.compare(String(req.body.password||""),u.password_hash))) return res.status(401).json({error:"Incorrect username or password."});
  req.session.userId=u.id; res.json({ok:true});
});
app.post("/api/logout",(req,res)=>req.session.destroy(()=>res.json({ok:true})));
app.get("/api/me",requireAuth,(req,res)=>res.json({user:req.user,holdings:db.prepare("SELECT h.stock_id,h.quantity,s.name,s.symbol,s.price FROM holdings h JOIN stocks s ON s.id=h.stock_id WHERE h.user_id=? AND h.quantity>0").all(req.user.id)}));

app.get("/api/market",(req,res)=>{
  const stocks=db.prepare("SELECT * FROM stocks ORDER BY name").all();
  const candles=db.prepare("SELECT stock_id,open,high,low,close,created_at FROM stock_candles WHERE id IN (SELECT id FROM stock_candles c2 WHERE c2.stock_id=stock_candles.stock_id ORDER BY id DESC LIMIT 60) ORDER BY id").all();
  res.json({stocks,candles,tickIntervalMs:TICK_INTERVAL_MS,nextTickAt:Date.now()+TICK_INTERVAL_MS});
});
app.post("/api/trade",requireAuth,(req,res)=>{
  const stock=db.prepare("SELECT * FROM stocks WHERE id=?").get(String(req.body.stockId||""));
  const side=req.body.side, qty=Number(req.body.quantity);
  if(!stock || !["buy","sell"].includes(side) || !Number.isFinite(qty) || qty<=0 || qty>1000000) return res.status(400).json({error:"Invalid trade."});
  const total=round(stock.price*qty);
  const user=db.prepare("SELECT * FROM users WHERE id=?").get(req.user.id);
  const holding=db.prepare("SELECT quantity FROM holdings WHERE user_id=? AND stock_id=?").get(user.id,stock.id);
  if(side==="buy" && user.balance<total) return res.status(400).json({error:"Not enough available cash."});
  if(side==="sell" && (!holding || holding.quantity<qty)) return res.status(400).json({error:"You do not own enough shares."});
  const tx=db.transaction(()=>{
    if(side==="buy"){
      db.prepare("UPDATE users SET balance=balance-? WHERE id=?").run(total,user.id);
      db.prepare("INSERT INTO holdings(user_id,stock_id,quantity) VALUES(?,?,?) ON CONFLICT(user_id,stock_id) DO UPDATE SET quantity=quantity+excluded.quantity").run(user.id,stock.id,qty);
    } else {
      db.prepare("UPDATE users SET balance=balance+? WHERE id=?").run(total,user.id);
      db.prepare("UPDATE holdings SET quantity=quantity-? WHERE user_id=? AND stock_id=?").run(qty,user.id,stock.id);
    }
    record(user.id,side,`${side.toUpperCase()} ${qty} ${stock.symbol} @ ${stock.price}`,side==="buy"?-total:total);
  });
  tx(); res.json({ok:true});
});

app.get("/api/scenarios",requireAuth,(req,res)=>{
  const list=db.prepare("SELECT id,title,difficulty,description,entry_fee,reward FROM scenarios WHERE active=1").all();
  res.json({scenarios:list});
});
app.post("/api/scenarios/:id/start",requireAuth,(req,res)=>{
  const sc=db.prepare("SELECT * FROM scenarios WHERE id=? AND active=1").get(req.params.id);
  const stake=Number(req.body.stake);
  if(!sc || !Number.isFinite(stake) || stake<sc.entry_fee || stake>req.user.balance) return res.status(400).json({error:"Choose a valid stake. It must cover the scenario entry fee."});
  db.prepare("UPDATE users SET balance=balance-? WHERE id=?").run(stake,req.user.id);
  const path=JSON.parse(sc.pattern);
  const run=db.prepare("INSERT INTO scenario_runs(user_id,scenario_id,cash,price,path) VALUES(?,?,?,?,?)")
    .run(req.user.id,sc.id,stake,100,JSON.stringify(path));
  record(req.user.id,"scenario_start",`${sc.title} started with ${stake} T`, -stake);
  res.json({runId:run.lastInsertRowid,step:0,price:100,totalSteps:path.length-1});
});
app.post("/api/scenarios/run/:runId/act",requireAuth,(req,res)=>{
  const run=db.prepare("SELECT * FROM scenario_runs WHERE id=? AND user_id=? AND status='active'").get(Number(req.params.runId),req.user.id);
  if(!run) return res.status(404).json({error:"Scenario run not found."});
  const action=req.body.action;
  if(!["buy","sell","wait"].includes(action)) return res.status(400).json({error:"Choose buy, sell or wait."});
  const path=JSON.parse(run.path), nextStep=run.step+1;
  if(nextStep>=path.length) return res.status(400).json({error:"Scenario is already complete."});
  let cash=run.cash, shares=run.shares, price=path[run.step];
  if(action==="buy" && cash>0){ shares += cash/price; cash=0; }
  if(action==="sell" && shares>0){ cash += shares*price; shares=0; }
  price=path[nextStep];
  let status="active";
  if(nextStep===path.length-1){
    cash += shares*price; shares=0; status="complete";
    const returned=round(cash);
    db.prepare("UPDATE users SET balance=balance+? WHERE id=?").run(returned,req.user.id);
    record(req.user.id,"scenario_result",`Scenario completed: ${returned} T returned`,returned);
  }
  db.prepare("UPDATE scenario_runs SET step=?,cash=?,shares=?,price=?,status=? WHERE id=?").run(nextStep,cash,shares,price,status,run.id);
  res.json({step:nextStep,price,cash:round(cash),shares:round(shares),status,result:status==="complete"?round(cash):null,totalSteps:path.length-1});
});
app.post("/api/scenarios/refresh",requireAuth,(req,res)=>{
  const cost=100;
  const user=db.prepare("SELECT balance FROM users WHERE id=?").get(req.user.id);
  if(user.balance<cost) return res.status(400).json({error:"Not enough cash to refresh."});
  db.prepare("UPDATE users SET balance=balance-? WHERE id=?").run(cost,req.user.id);
  record(req.user.id,"scenario_refresh","Scenario list reshuffled",-cost);
  res.json({ok:true,cost});
});

app.get("/api/history",requireAuth,(req,res)=>{
  res.json({transactions:db.prepare("SELECT kind,details,amount,created_at FROM transactions WHERE user_id=? ORDER BY id DESC LIMIT 30").all(req.user.id)});
});
app.get("/api/admin/overview",requireAuth,requireAdmin,(req,res)=>{
  res.json({users:db.prepare("SELECT id,username,balance,is_admin,created_at FROM users ORDER BY id DESC").all(),
    stocks:db.prepare("SELECT id,name,symbol,price,volatility,trend FROM stocks ORDER BY name").all(),
    scenarios:db.prepare("SELECT id,title,difficulty,entry_fee,reward,active FROM scenarios").all()});
});
app.post("/api/admin/users/:id/balance",requireAuth,requireAdmin,(req,res)=>{
  const amount=Number(req.body.amount);
  if(!Number.isFinite(amount) || amount<0 || amount>1e12) return res.status(400).json({error:"Enter a valid balance."});
  const user=db.prepare("SELECT id FROM users WHERE id=?").get(Number(req.params.id));
  if(!user) return res.status(404).json({error:"User not found."});
  db.prepare("UPDATE users SET balance=? WHERE id=?").run(amount,user.id);
  record(user.id,"admin_adjustment","Balance adjusted by administrator",amount);
  res.json({ok:true});
});
app.post("/api/admin/stocks/:id",requireAuth,requireAdmin,(req,res)=>{
  const price=Number(req.body.price), trend=Number(req.body.trend), volatility=Number(req.body.volatility);
  if(![price,trend,volatility].every(Number.isFinite)||price<=0||volatility<0||volatility>0.2||Math.abs(trend)>0.05) return res.status(400).json({error:"Invalid market settings."});
  db.prepare("UPDATE stocks SET price=?,trend=?,volatility=? WHERE id=?").run(price,trend,volatility,req.params.id);
  res.json({ok:true});
});
app.post("/api/admin/scenarios/:id/toggle",requireAuth,requireAdmin,(req,res)=>{
  db.prepare("UPDATE scenarios SET active=? WHERE id=?").run(req.body.active?1:0,req.params.id);
  res.json({ok:true});
});

app.use(express.static(path.join(__dirname,"public")));
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));

function marketTick(){
  const stocks=db.prepare("SELECT * FROM stocks").all();
  const update=db.prepare("UPDATE stocks SET previous=price,price=?,updated_at=CURRENT_TIMESTAMP WHERE id=?");
  const addCandle=db.prepare("INSERT INTO stock_candles(stock_id,open,high,low,close) VALUES(?,?,?,?,?)");
  const rand=()=>((Math.random()+Math.random()+Math.random()+Math.random())/4-.5)*2;
  const tx=db.transaction(()=>stocks.forEach(s=>{
    // Gentle trend + bounded noise + slight mean-reversion; prices do not jump wildly.
    const drift=s.trend;
    const noise=rand()*s.volatility;
    const reversion=((s.previous-s.price)/s.price)*0.04;
    const change=Math.max(-0.055,Math.min(0.055,drift+noise+reversion));
    const close=round(Math.max(1,s.price*(1+change)));
    const open=s.price;
    const wick=Math.abs(change)*0.35+0.001;
    const high=round(Math.max(open,close)*(1+wick*Math.random()));
    const low=round(Math.min(open,close)*(1-wick*Math.random()));
    update.run(close,s.id);
    addCandle.run(s.id,round(open),high,low,close);
  }));
  tx();
}
setInterval(marketTick,TICK_INTERVAL_MS);
app.listen(PORT,()=>console.log(`TRADEX running on http://localhost:${PORT}`));
