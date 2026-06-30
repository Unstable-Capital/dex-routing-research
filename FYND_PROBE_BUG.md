# Fynd PathFrankWolfe probe-amount units bug

**Status:** confirmed in Fynd `path_frank_wolfe.rs` (v0.82.0). Faithfully reproduced
by our JS replica. Affects cross-decimal / cross-price pairs (e.g. WETH→USDC);
invisible on like-kind pairs (USDC→USDT), which is why it survives stable-swap
benchmarks.

## Summary

The Frank-Wolfe candidate-discovery probe is computed in **output-token units** but
then used as an **input-token amount** for the Bellman-Ford candidate order. The two
are only commensurate when input and output tokens share decimals *and* price. For a
pair like WETH (18-dec, ~$1560) → USDC (6-dec, ~$1), the probe is mis-sized by
`tokenPerWei[input] / tokenPerWei[output]` ≈ **6.4×10⁸**, collapsing to ~10⁻¹² WETH.
At that microscopic amount every BF edge's output floors to 0 → no candidate found →
PFW returns single-path even when splitting would gain tens of bps.

## Exact location

`fynd-core/src/algorithm/path_frank_wolfe.rs`

1. **`gas_cost_output_tokens` (≈ line 244-267)** — computes gas cost using the
   *output* token's price (`token_prices[last_swap.token_out()]`), giving a value in
   output-token raw units. This is **correct for the net-output comparison** (net
   amount is denominated in output tokens) but wrong as a probe input.

2. **`compute_probe_amount` (line 75-93)**:
   ```rust
   let gas_floor = gas_cost_output_tokens / price_impact;   // OUTPUT-token units
   let probe_amount = BigUint::from(gas_floor.ceil() as u128);
   let (max_probe_amount, _) = split_amount(total_amount, self.config.max_probe);  // INPUT-token units
   if probe_amount > max_probe_amount { return None; }
   Some(probe_amount)
   ```
   `gas_floor` is in output-token units; `max_probe_amount` is a fraction of
   `total_amount` (input-token units). Mixed without normalization.

3. **`find_candidate_path` (line 198-208)**:
   ```rust
   let probe_order = Order::new(token_in, token_out, probe_amount.clone(), OrderSide::Sell, ...);
   ```
   `probe_amount` (output-token-scaled) is used as the **input** amount (`token_in`)
   for the BF candidate solve.

## Numerical confirmation (block 25,421,233)

| | WETH→USDC (cross) | USDC→USDT (like-kind) |
|---|---|---|
| price_impact | 0.011 | 0.0010 |
| tokenPerWei[in]/[out] | 1.0 / 1.57e-9 = 6.37e8 | 1.57e-9 / 1.57e-9 ≈ 1 |
| Fynd probe | 3.7e6 wei = 3.7e-12 WETH | 2.07e7 = 20.7 USDC |
| Correct probe (input units) | 2.38e15 wei = 0.0024 WETH | 2.06e7 = 20.6 USDC |
| mis-size | 6.37e8× | ~1× |
| faithful PFW outcome | single-path | split (3 paths) |

## Root cause

The probe needs gas expressed in the **input** token (to be comparable to
`total_amount` and usable as a BF order amount). Fynd reuses `gas_cost_output_tokens`,
which is denominated in the **output** token.

## Fix (for Fynd)

Compute a separate input-denominated gas cost for the probe:
```rust
// gas in INPUT-token units: gas_cost_wei * tokenPerWei[token_in]
let gas_cost_input_tokens = gas_cost_wei.to_f64() * token_price_in;   // token_prices[token_in]
let gas_floor = gas_cost_input_tokens / price_impact;
```
Keep `gas_cost_output_tokens` for the net-output comparison (that one is correct).

Alternatively, keep everything in wei: `probe = gas_cost_wei / price_impact`, then
the probe is already in input-native (wei) units for an ETH-input order — but for
non-ETH inputs you still need the input token's price, so the explicit
`tokenPerWei[token_in]` conversion is the general fix.

## Our replica

`algorithms/path-frank-wolfe/pfw.js` originally reproduced the bug faithfully under
`probeMode: 'gas'`. We have since applied the clean fix described above:

- Added `gasCostInputTokens(totalGas, gas, src)` = `totalGas * gasPriceWei *
  tokenPerWei[src]` — gas in INPUT-token raw units.
- `computeProbe` (gas mode) now uses `gasCostInputTokens / price_impact`, so the probe
  is dimensionally consistent with `total_amount` and usable as a BF input order.
- `gasCostOutputTokens` is retained **only** for the net-output comparison
  (single vs split), where output-token units are correct.

After the fix, `probeMode: 'gas'` is the principled default. Verified at block
25,421,359: WETH→USDC produces the correct ~2.66e15 wei (0.0027 WETH) probe and splits
(2 paths) where the buggy probe (4.19e6 wei) collapsed to single-path; USDC→USDT is
unchanged (3 paths). `probeMode: 'fraction'` (probe = `min_split` of `total_amount`)
remains available as a gas-agnostic heuristic fallback.
