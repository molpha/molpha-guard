//! The program's renderer against `vectors/render.json` (template format v2), the same file the
//! TypeScript generator writes and the Go renderer asserts.

use molpha_guard::render::{self, Header, Hint, Request};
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

fn load() -> Value {
    let raw = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../vectors/render.json")).unwrap();
    serde_json::from_str(&raw).unwrap()
}

struct Tpl {
    name: String,
    header: Header,
    body: Vec<u8>,
}

fn templates(v: &Value) -> Vec<Tpl> {
    v["templates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            let body = unhex(t["bodyHex"].as_str().unwrap());
            let header = render::validate(&body).unwrap();
            assert_eq!(u64::from(header.family), t["family"].as_u64().unwrap());
            assert_eq!(u64::from(header.variant), t["variant"].as_u64().unwrap());
            assert_eq!(u64::from(header.hint_side), t["hintSide"].as_u64().unwrap());
            assert_eq!(u64::from(header.other_rel), t["otherRel"].as_u64().unwrap());
            assert_eq!(
                format!("0x{}", hex(&solana_keccak_hasher::hashv(&[&body]).to_bytes())),
                t["keccak"].as_str().unwrap()
            );
            Tpl { name: t["name"].as_str().unwrap().to_string(), header, body }
        })
        .collect()
}

struct OwnedHint {
    subject: [u8; 32],
    counter: [u8; 32],
    keys: [[u8; 32]; 4],
    texts: [String; 2],
}

impl OwnedHint {
    fn from_json(h: &Value) -> Option<Self> {
        let h = h.as_object()?;
        let keys: Vec<[u8; 32]> =
            h["keys"].as_array().unwrap().iter().map(|k| b58decode(k.as_str().unwrap())).collect();
        let texts: Vec<String> =
            h["texts"].as_array().unwrap().iter().map(|t| t.as_str().unwrap().to_string()).collect();
        Some(OwnedHint {
            subject: b58decode(h["subject"].as_str().unwrap()),
            counter: b58decode(h["counter"].as_str().unwrap()),
            keys: keys.try_into().unwrap(),
            texts: texts.try_into().unwrap(),
        })
    }
    fn view(&self) -> Hint<'_> {
        Hint {
            subject: self.subject,
            counter: self.counter,
            keys: self.keys,
            texts: [self.texts[0].as_bytes(), self.texts[1].as_bytes()],
        }
    }
}

#[test]
fn renders_every_vector() {
    let v = load();
    let tpls = templates(&v);
    assert_eq!(tpls.len(), 5);
    let cases = v["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 60);
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let r = &c["request"];
        let in_mint = b58decode(r["inMint"].as_str().unwrap());
        let out_mint = b58decode(r["outMint"].as_str().unwrap());
        let params: [u32; 8] = c["params"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap() as u32)
            .collect::<Vec<_>>()
            .try_into()
            .unwrap();
        let hint = OwnedHint::from_json(&c["hint"]);
        let hint = hint.as_ref().map(|h| h.view());
        let req = Request {
            in_mint: &in_mint,
            out_mint: &out_mint,
            in_amount: r["inAmount"].as_str().unwrap().parse().unwrap(),
            min_out: r["minOut"].as_str().unwrap().parse().unwrap(),
            in_decimals: c["decimals"]["in"].as_u64().unwrap() as u8,
            out_decimals: c["decimals"]["out"].as_u64().unwrap() as u8,
        };

        // Applicability: exactly the templates the generator lists.
        let want: Vec<&str> = c["applies"].as_array().unwrap().iter().map(|x| x.as_str().unwrap()).collect();
        let got: Vec<&str> =
            tpls.iter().filter(|t| render::applies(&t.header, &req, hint.as_ref())).map(|t| t.name.as_str()).collect();
        assert_eq!(got, want, "{name} applies");

        let t = tpls.iter().find(|t| t.name == c["shape"].as_str().unwrap()).unwrap();
        assert_eq!(u64::from(t.header.family), c["family"].as_u64().unwrap(), "{name}");
        assert_eq!(u64::from(t.header.variant), c["variant"].as_u64().unwrap(), "{name}");
        let values = render::slot_values(&t.body, &req, &params, hint.as_ref()).unwrap();
        let slots = c["slots"].as_object().unwrap();
        for (k, want) in slots {
            let (ty, arg) = k.split_once('.').unwrap();
            let got = values
                .get(ty.parse().unwrap(), arg.parse().unwrap())
                .unwrap_or_else(|| panic!("{name} slot {k} unused"));
            assert_eq!(std::str::from_utf8(got).unwrap(), want.as_str().unwrap(), "{name} slot {k}");
        }
        let out = render::render(&t.body, &values).unwrap();
        assert_eq!(std::str::from_utf8(&out).unwrap(), c["canonical"].as_str().unwrap(), "{name}");
        let id = render::source_id(&t.body, &values).unwrap();
        assert_eq!(format!("0x{}", hex(&id)), c["sourceId"].as_str().unwrap(), "{name}");

        // Every other template refuses the request rather than rendering something.
        for o in tpls.iter().filter(|o| !want.contains(&o.name.as_str())) {
            assert_eq!(
                render::slot_values(&o.body, &req, &params, hint.as_ref()).err(),
                Some(render::RenderError::NotApplicable),
                "{name} via {}",
                o.name
            );
        }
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
    // header: magic, family 1, variant 0, hint_side, other_rel, count
    let hdr = |hs: u8, or: u8, n: u8| -> Vec<u8> { [b"MGT2".as_slice(), &[1, 0, 0, hs, or, n, 0]].concat() };
    assert!(render::validate(&hdr(0, 0, 0)).is_ok());
    assert!(render::validate(b"MGT1\x01\x00\x00\x00\x00\x00\x00").is_err()); // v1 magic
    assert!(render::validate(&[b"MGT2".as_slice(), &[0, 0, 0, 0, 0, 0, 0]].concat()).is_err()); // family 0
    assert!(render::validate(&hdr(3, 0, 0)).is_err()); // hint side
    assert!(render::validate(&hdr(1, 3, 0)).is_err()); // other rel
    assert!(render::validate(&hdr(0, 1, 0)).is_err()); // other rel without a hint
    assert!(render::validate(&[hdr(0, 0, 1), vec![1, 10, 0]].concat()).is_err()); // slot type 10
    assert!(render::validate(&[hdr(0, 0, 1), vec![1, 0, 0]].concat()).is_err()); // slot type 0
    assert!(render::validate(&[hdr(1, 0, 1), vec![1, 5, 4]].concat()).is_err()); // key arg 4
    assert!(render::validate(&[hdr(0, 0, 1), vec![1, 9, 0x80]].concat()).is_err()); // param arg
    assert!(render::validate(&[hdr(0, 0, 1), vec![1, 4, 0]].concat()).is_err()); // hinted slot, no hint
    assert!(render::validate(&[hdr(1, 0, 1), vec![1, 4, 0]].concat()).is_ok());
    assert!(render::validate(&[hdr(0, 0, 1), vec![1, 1, 0], b"x".to_vec()].concat()).is_err()); // trailing
    assert!(render::validate(&[hdr(0, 0, 1), vec![0, 5, 0, b'a']].concat()).is_err()); // short literal

    let a = [1u8; 32];
    let b = [2u8; 32];
    let p = [0u32; 8];
    let unhinted = [hdr(0, 0, 1), vec![1, 1, 0]].concat();
    let req = Request { in_mint: &a, out_mint: &b, in_amount: 1, min_out: 1, in_decimals: 10, out_decimals: 6 };
    assert_eq!(render::slot_values(&unhinted, &req, &p, None).err(), Some(render::RenderError::Decimals));
    let req = Request { in_decimals: 9, ..req };
    let mut deviation = p;
    deviation[0] = 10_000;
    assert_eq!(render::slot_values(&unhinted, &req, &deviation, None).err(), Some(render::RenderError::Deviation));
    let same = Request { out_mint: &a, ..req };
    assert_eq!(render::slot_values(&unhinted, &same, &p, None).err(), Some(render::RenderError::SameMint));

    // A hinted template: no hint, a hint for the other mint, a counter the rule excludes, bad text.
    let hinted = [hdr(1, 1, 1), vec![1, 6, 0]].concat();
    let mut h = Hint { subject: a, counter: b, keys: [[0; 32]; 4], texts: [b"quote_token_price_base_token", b""] };
    assert!(render::slot_values(&hinted, &req, &p, Some(&h)).is_ok());
    assert_eq!(render::slot_values(&hinted, &req, &p, None).err(), Some(render::RenderError::NotApplicable));
    h.subject = b;
    assert_eq!(render::slot_values(&hinted, &req, &p, Some(&h)).err(), Some(render::RenderError::NotApplicable));
    h.subject = a;
    h.counter = [3; 32];
    assert_eq!(render::slot_values(&hinted, &req, &p, Some(&h)).err(), Some(render::RenderError::NotApplicable));
    h.counter = b;
    h.texts[0] = b"x\"y";
    assert_eq!(render::slot_values(&hinted, &req, &p, Some(&h)).err(), Some(render::RenderError::BadHint));
    assert!(!render::valid_hint_text(&[b'a'; 33]));
    assert!(render::valid_hint_text(&[b'a'; 32]));
}
