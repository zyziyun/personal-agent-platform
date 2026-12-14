---
name: pa-market
description: Free stock, index and ETF market data for China A-shares (Shanghai/Shenzhen/Beijing), Hong Kong, the US and other markets — find a symbol by Chinese or English name, latest quotes, price history (daily/weekly/monthly/intraday), company profile and valuation, and news, via Sina, Eastmoney (akshare) and Yahoo Finance (yfinance). Use whenever the user asks about 股票/股价/行情/大盘/指数/ETF/基金净值走势/市值/市盈率/财报/个股新闻, or wants a chart or table built from market data.
---

# Market data (free, no API key)

One command covers the common questions. It prints JSON; every result carries its `source`, and quotes carry a `time`.

```bash
python3 /home/gem/.codex/tools/pa-market/pa-market.py <command> ...
```

The command is not on PATH; use the absolute path. The data libraries live in a private venv that the sandbox installs in the background
after it starts. If a command prints that it is installing them (a brand-new sandbox, about a minute), it simply waits for that install and then answers;
`setup --verify` prints the installed versions.

## Commands

```bash
pa-market.py search 茅台                      # name or code -> symbols (A-share, HK, US, exchange ETFs)
pa-market.py quote 600519 0700.HK AAPL sh000001  # latest price, change, open/high/low, volume, time
pa-market.py history 600519 --start 2026-01-01 --end 2026-06-30 [--interval 1d|1wk|1mo|1m|5m|15m|30m|60m] [--adjust qfq|hfq|none] [--limit 60] [--csv <file>] [--chart]
pa-market.py info 600519                       # profile, market cap, PE/PB, margins, 52-week range, analyst target
pa-market.py news 600519 --limit 10            # latest headlines with links
```

(The examples shorten the path; always call it by the absolute path above.)

- `history` defaults to the last 90 days of daily bars, forward adjusted (`qfq`). It prints the newest `--limit` rows (0 = all);
  `--csv` writes every row to a file (put it in the task folder) for charts or further analysis.
- Intraday bars come from Yahoo and only reach back a short window (about 7 days for 1m, 60 days for the others).

## Symbols

When unsure of a code, run `search` first; never guess a code from memory.

| Market | Accepted forms | Notes |
| --- | --- | --- |
| A-shares, ETFs, indexes | `sh600519`, `600519.SS`, `600519` | A bare 6-digit code is read as a stock or fund (6/5/9 -> Shanghai, 0/1/2/3 -> Shenzhen, 4/8/92 -> Beijing). **Indexes need the prefix**: `sh000001` 上证指数, `sz399001` 深证成指, `sz399006` 创业板指, `sh000300` 沪深300, `sh000688` 科创50 — a bare `000001` is 平安银行. |
| Hong Kong | `0700.HK`, `hk00700`, `00700` | |
| US and everything else | Yahoo symbols: `AAPL`, `^GSPC`, `^IXIC`, `^HSI`, `7203.T`, `BTC-USD`, `CNY=X` | |

## Sources and what the numbers mean

- A-share quotes (stocks, ETFs, indexes) come from Sina in real time. In `history`, A-share stocks and ETFs come from Eastmoney
  (`volume_lots` is in lots of 100 shares, `change_pct` and `turnover_pct` are percentages); indexes come from Sina and their latest
  daily bar appears only after the close (use `quote` for today).
- Hong Kong, US and other markets come from Yahoo; quotes may be delayed up to 15 minutes. Check `market_state` (`PRE`, `REGULAR`, `POST`, `CLOSED`)
  and `time` before calling a price "current"; outside trading hours the price is the last close.
- `info` merges Yahoo's ratios with Eastmoney's company card for A-shares. Yahoo's ratios are its own computation and can differ from Chinese data sites.
- These are free public sources: an individual call can fail or time out. Report a failure truthfully (the JSON has `error`), retry once if it looks like a network hiccup,
  and never fill a gap with remembered or invented numbers.

## Going further: the libraries directly

The venv has `akshare` and `yfinance` (with pandas):

```bash
/home/gem/.codex/tools/pa-market/venv/bin/python - <<'PY'
import akshare as ak, yfinance as yf
print(ak.stock_financial_abstract_ths(symbol="600519", indicator="按年度").tail(5))   # A-share financial summary by year
print(ak.stock_bid_ask_em(symbol="600519"))                                            # A-share five-level order book
print(yf.Ticker("AAPL").income_stmt)                                                   # also balance_sheet, cashflow, dividends, earnings_dates, option_chain
PY
```

- akshare has hundreds of functions (sectors, fund flows, dragon-tiger lists, macro data, futures, funds): see https://akshare.akfamily.xyz/data/index.html
  and try one on a small range first; many scrape web pages and can break or be slow.
- Avoid full-market snapshots such as `ak.stock_zh_a_spot_em()` or `ak.stock_zh_a_spot()` unless the task needs every stock: they page through
  the whole market and take one to three minutes.

## Delivery

- Lead with the answer: price, change and its time, or the trend and key numbers for the period asked; name the source and the as-of time
  (for example "Sina quotes, 2026-10-16 13:27 Beijing time").
- For a trend or a K-line, show a chart, not a long list of numbers and not an image: `history --chart` adds a `chart` field holding a
  ready ```chart code block (the rows shown, with MA5/MA20 when there are 30 or more). Paste it into the reply as is, changing only its `title`
  (the company name instead of the code, in the user's language) and `note`. The console draws it live from the numbers. For other charts
  (several stocks' changes, revenue by year, holdings) write the ```chart block yourself as the main-session instructions describe.
- This is market data, not investment advice. When the user asks what to buy or sell, give the facts and the considerations, not a recommendation;
  this skill places no trades.
