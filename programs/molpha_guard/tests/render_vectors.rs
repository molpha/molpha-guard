//! The program's renderer against `vectors/render.v1.json` (frozen template format v1; the program moves to v2 next), the same file the TypeScript generator
//! writes and the Go renderer asserts.

use molpha_guard::render::{self, Pin, Request, Thresholds};
use serde_json::Value;

fn b58decode(s: &str) -> [u8; 32] {
    const A: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let mut out = [0u8; 32];
    for c in s.bytes() {
        let mut carry = A.iter().position(|&x| x == c).expect("base58 char") as u32;
        for b in out.iter_mut().rev() {
            carry += u32::from(*b) * 58;
            *b = carry as u8;
            carry >>= 8;
        }
        assert_eq!(carry, 0, "{s} does not fit 32 bytes");
    }
    out
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

fn shape_id(s: &str) -> u8 {
    ["agg", "pool_xin_yq", "pool_xin_y", "pool_xout_yq", "pool_xout_y"]
        .iter()
        .position(|x| *x == s)
        .unwrap() as u8
}

#[test]
fn renders_every_vector() {
    let raw = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../vectors/render.v1.json")).unwrap();
    let v: Value = serde_json::from_str(&raw).unwrap();

    let mut bodies: Vec<Vec<u8>> = vec![Vec::new(); 5];
    for t in v["templates"].as_array().unwrap() {
        let body = unhex(t["bodyHex"].as_str().unwrap());
        let (shape, _) = render::validate(&body).unwrap();
        assert_eq!(shape, shape_id(t["shape"].as_str().unwrap()));
        assert_eq!(
            format!("0x{}", hex(&solana_keccak_hasher::hashv(&[&body]).to_bytes())),
            t["keccak"].as_str().unwrap()
        );
        bodies[shape as usize] = body;
    }

    let cases = v["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 60);
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let r = &c["request"];
        let in_mint = b58decode(r["inMint"].as_str().unwrap());
        let out_mint = b58decode(r["outMint"].as_str().unwrap());
        let p = &c["policy"];
        let n = |k: &str| p[k].as_u64().unwrap();
        let t = Thresholds {
            max_deviation_bps: n("maxDeviationBps") as u16,
            max_trade_usd: n("maxTradeUsd") as u32,
            max_ref_age_s: n("maxRefAgeS") as u16,
            min_volume_usd: n("minVolumeUsd") as u32,
            max_size_bps_volume: n("maxSizeBpsVolume") as u16,
            min_reserve_usd: n("minReserveUsd") as u32,
            max_size_bps_reserve: n("maxSizeBpsReserve") as u16,
            min_tx_1h: n("minTx1h") as u32,
        };
        let pin = c["pin"].as_object().map(|o| Pin {
            unlisted: b58decode(o["unlisted"].as_str().unwrap()),
            pool: b58decode(o["pool"].as_str().unwrap()),
            base: b58decode(o["base"].as_str().unwrap()),
            quote: b58decode(o["quote"].as_str().unwrap()),
        });
        let req = Request {
            in_mint: &in_mint,
            out_mint: &out_mint,
            in_amount: r["inAmount"].as_str().unwrap().parse().unwrap(),
            min_out: r["minOut"].as_str().unwrap().parse().unwrap(),
            in_decimals: c["decimals"]["in"].as_u64().unwrap() as u8,
            out_decimals: c["decimals"]["out"].as_u64().unwrap() as u8,
        };
        let shape = render::shape_of(&in_mint, &out_mint, pin.as_ref()).unwrap();
        assert_eq!(shape, shape_id(c["shape"].as_str().unwrap()), "{name}");
        let body = &bodies[shape as usize];
        let (_, used) = render::validate(body).unwrap();
        let values = render::slot_values(shape, used, &req, &t, pin.as_ref()).unwrap();
        for (k, want) in c["slots"].as_object().unwrap() {
            let id: usize = k.parse().unwrap();
            if used & (1 << id) != 0 {
                assert_eq!(std::str::from_utf8(&values[id]).unwrap(), want.as_str().unwrap(), "{name} slot {id}");
            }
        }
        let out = render::render(body, &values).unwrap();
        assert_eq!(std::str::from_utf8(&out).unwrap(), c["canonical"].as_str().unwrap(), "{name}");
        let id = render::source_id(body, &values).unwrap();
        assert_eq!(format!("0x{}", hex(&id)), c["sourceId"].as_str().unwrap(), "{name}");
    }
}

#[test]
fn base58_and_dec_edges() {
    assert_eq!(render::base58(&[0u8; 32]), b"11111111111111111111111111111111".to_vec());
    let sol = b58decode("So11111111111111111111111111111111111111112");
    assert_eq!(render::base58(&sol), b"So11111111111111111111111111111111111111112".to_vec());
    assert_eq!(render::base58(&[0xff; 32]), b"JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG".to_vec());
    assert_eq!(render::dec(0, 6), b"0".to_vec());
    assert_eq!(render::dec(1, 6), b"0.000001".to_vec());
    assert_eq!(render::dec(1_500_000, 6), b"1.5".to_vec());
    assert_eq!(render::dec(2_000_000, 6), b"2".to_vec());
    assert_eq!(render::dec(123, 0), b"123".to_vec());
    assert_eq!(render::dec(200, 4), b"0.02".to_vec());
    assert_eq!(render::dec(u128::from(u64::MAX) * 10_000, 9), b"184467440737095.51615".to_vec());
}

#[test]
fn refuses_bad_templates_and_requests() {
    assert!(render::validate(b"MGT1\x00\x01\x00\x07").is_err());
    assert!(render::validate(b"MGT1\x00\x01\x00\x01\x14").is_err()); // slot 20
    assert!(render::validate(b"MGT1\x00\x01\x00\x01\x09extra").is_err());
    assert!(render::validate(b"MGT1\x05\x00\x00").is_err());
    let a = [1u8; 32];
    let b = [2u8; 32];
    let req = Request { in_mint: &a, out_mint: &b, in_amount: 1, min_out: 1, in_decimals: 10, out_decimals: 6 };
    assert_eq!(render::slot_values(0, 0, &req, &Thresholds::default(), None), Err(render::RenderError::Decimals));
    let req = Request { in_decimals: 9, ..req };
    let t = Thresholds { max_deviation_bps: 10_000, ..Default::default() };
    assert_eq!(render::slot_values(0, 0, &req, &t, None), Err(render::RenderError::Deviation));
    assert_eq!(render::shape_of(&a, &a, None), Err(render::RenderError::SameMint));
}
