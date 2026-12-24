import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Handshake, keyPair, type CipherState } from '../src/link-noise.js';

// Produced by the Rust crate snow 0.9 with static keys of 0x11 and 0x22, ephemeral keys of 0x33 and 0x44, a pre-shared key of 0x55,
// the prologue and payloads below, and two transport messages in each direction, initiator first.
const vectors = {
  ik: {
    first: '7b0d47d93427f8311160781c7c733fd89f88970aef490d8aa0ee19a4cb8a1b14180209d22e6c95bf3b198efd0e3af2c121a6a3464ded18bd60a996a63e55b86958f8d8d7a846dfb2ff8fe783f09a176f72908e9b0bce654653b8bf0fe562334b7f86c225660ec1d25459cce553',
    second: 'ff2ee45601ec1b67310c7790404585ae697331eee1c1f8cf2419731c1fff3e6b2dc2ae13d254cfc6cfcfa8f512ecac9ef2e07d1a1e80b0203287f80fec3d',
    transport: [
      'd99f3eef01d4d056bcfe78087d10f124a4ea0ddc1a14dacef118c2defb85b1e6852e', 'b03105ec3eb565c5140723fe38b1369293bed3062f9475f7fc44a16f398c872a0a4a',
      '7aa94a81de660d74a5baab2d8d5354b5ffd5357769746f58159e2c673e47cdbd43bf', 'fee09b56e3bc585f1be4d3e10eaafa9e126ea527eaf54c8f0107b4dc1c44e7b43b22',
    ],
  },
  ikpsk2: {
    first: '7b0d47d93427f8311160781c7c733fd89f88970aef490d8aa0ee19a4cb8a1b144b3944efabe6dbf0bbf813c9a6b1fd373da6585a9d41e0f4d219fb69bd0be935c28393d6119112569668462865bc2930e5921c4b05f43f5af307d2a12f296f4e2acf125cd39ba5d87a31fe67fc',
    second: 'ff2ee45601ec1b67310c7790404585ae697331eee1c1f8cf2419731c1fff3e6b20e9b2635c0eea66c9844f66154de2f936326d163ec34d47dbbab8bc856d',
    transport: [
      'f17dc2de40fbcfba96949390c6830b5dc242adf9e7509dec418ef670d23b9cacecfe', 'd8c4748b60f6fc46de642e7e7bed9b4bad7a602f2a3ff7ac236c2aef8c85a61192b8',
      '48b80ca05d2715da47f44ba36e305bfc66c3dec5c9c739482de83d54f2111ce3f61e', '28f7be9ebdda3e85557bb79cc99aeeaf69098386e3e8e9a160e5dca54b9a7acf1b0d',
    ],
  },
};

const fixed = (byte: number) => keyPair('x25519', Buffer.alloc(32, byte));
const prologue = Buffer.from('quotient test prologue');
function pair(psk?: Buffer, rs = fixed(0x22).publicKey) {
  return {
    i: new Handshake({ initiator: true, prologue, s: fixed(0x11), rs, e: fixed(0x33), psk }),
    r: new Handshake({ initiator: false, prologue, s: fixed(0x22), e: fixed(0x44), psk }),
  };
}

for (const [name, vector] of Object.entries(vectors)) {
  test(`Noise ${name} matches snow byte for byte`, () => {
    const { i, r } = pair(name === 'ikpsk2' ? Buffer.alloc(32, 0x55) : undefined);
    const first = i.write(Buffer.from('first payload'));
    assert.equal(first.toString('hex'), vector.first);
    assert.equal(r.read(first).toString(), 'first payload');
    assert.deepEqual(r.remoteStatic, fixed(0x11).publicKey);
    const second = r.write(Buffer.from('second payload'));
    assert.equal(second.toString('hex'), vector.second);
    assert.equal(i.read(second).toString(), 'second payload');
    const a = i.split(), b = r.split();
    const texts = ['one from initiator', 'one from responder', 'two from initiator', 'two from responder'];
    for (const [index, text] of texts.entries()) {
      const [from, to]: CipherState[] = index % 2 ? [b.send, a.receive] : [a.send, b.receive];
      const sealed = from!.encrypt(Buffer.from(text));
      assert.equal(sealed.toString('hex'), vector.transport[index]);
      assert.equal(to!.decrypt(sealed)?.toString(), text);
    }
  });
}

test('Noise refuses altered messages without losing its place, and all-zero X25519 results', () => {
  const { i, r } = pair();
  const first = i.write(Buffer.alloc(0));
  const altered = Buffer.from(first); altered[altered.length - 1]! ^= 1;
  assert.throws(() => r.read(altered));
  r.read(first);
  const second = r.write(Buffer.alloc(0));
  const bad = Buffer.from(second); bad[40]! ^= 1;
  assert.throws(() => i.read(bad));
  i.read(second);
  const a = i.split(), b = r.split();
  assert.throws(() => i.split());
  assert.throws(() => i.write(Buffer.alloc(0)));
  const sealed = a.send.encrypt(Buffer.from('x'));
  const broken = Buffer.from(sealed); broken[0]! ^= 1;
  // A failed attempt does not use up a nonce, and a repeated message does not open twice.
  assert.equal(b.receive.decrypt(broken), undefined);
  assert.equal(b.receive.decrypt(sealed)?.toString(), 'x');
  assert.equal(b.receive.decrypt(sealed), undefined);
  assert.throws(() => pair(undefined, Buffer.alloc(32)).i.write(Buffer.alloc(0)), /all-zero|derive|failed/i);
  const zero = pair();
  assert.throws(() => zero.r.read(Buffer.concat([Buffer.alloc(32), first.subarray(32)])));
});
