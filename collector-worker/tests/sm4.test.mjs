import test from 'node:test';
import assert from 'node:assert/strict';
import { sm4EcbEncryptB64, sm4EcbEncryptBlock, hexToBytes, bytesToHex } from '../src/lib/sm4.js';
import { cmbSignedHeaders, finprodHeaders, cfwebHeaders, CMB_FINPROD_KEY_RAW, CMB_CF_KEY_RAW } from '../src/parsers/cmb.js';

test('SM4 GB/T 32907-2016 national standard vector', () => {
  const key = hexToBytes('0123456789ABCDEFFEDCBA9876543210');
  const pt = hexToBytes('0123456789ABCDEFFEDCBA9876543210');
  const out = sm4EcbEncryptBlock(pt, key);
  assert.equal(bytesToHex(out), '681edf34d206965e86b3e94f536e4246');
});

// Cross-validated with main repo .venv Python app.providers.sm4.sm4_ecb_encrypt_b64:
test('SM4 ECB + PKCS7 + Base64 matches Python vectors (incl. UTF-8 Chinese)', () => {
  const vectors = [
    ['FinProd|1767225600000', 'XBILEWN2h1DJACiF', 'Uo/6S0ZN7tCaoPEOM6pXMuK0cZuJ0t0hrxbg2daPx8I='],
    ['LB50.22_CFWebUI|1767225600123', '9qwBGju73JAXid48', '2mVwkwK5k1HkZUFSMOIynSBVP/2d6yQ7Phkuw++sBGw='],
    ['中文签名|2027-01-01|特殊字符+%&=', '0123456789abcdef', 'vn8K9gK1o37H70VqI7na/lSPTiOLXSBRuj42wF6Bngot6fSZW7KgIT62ZNv02gWq'],
    ['FinProd|0', '9qwBGju73JAXid48', '7441p80xXgC1cyBTk9p/uA=='],
  ];
  for (const [pt, key, expected] of vectors) {
    assert.equal(sm4EcbEncryptB64(pt, key), expected);
  }
});

test('CMB signed headers shape and keys', () => {
  assert.equal(CMB_FINPROD_KEY_RAW.length, 16);
  assert.equal(CMB_CF_KEY_RAW.length, 16);
  const h = finprodHeaders(1767225600000);
  assert.equal(h.appId, 'FinProd');
  assert.equal(h.timespan, '1767225600000');
  assert.equal(h.signature, 'Uo/6S0ZN7tCaoPEOM6pXMuK0cZuJ0t0hrxbg2daPx8I=');
  assert.equal(h['X-B3-BusinessId'], 'LB502215022898');
  assert.equal(h.Origin, 'https://finprod.paas.cmbchina.com');
  const c = cfwebHeaders(1767225600123);
  assert.equal(c.signature, '2mVwkwK5k1HkZUFSMOIynSBVP/2d6yQ7Phkuw++sBGw=');
  assert.equal(cmbSignedHeaders('FinProd', CMB_FINPROD_KEY_RAW, 1).signature.length > 0, true);
});
