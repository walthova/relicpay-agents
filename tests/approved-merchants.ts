import { assert } from "chai";
import { parseApprovedMerchants } from "../app/src/lib/approved-merchants";
import merchants from "../app/src/lib/merchants.json";

describe("dashboard approved merchants", () => {
  const address = "11111111111111111111111111111111";
  const keys = (input: string) => parseApprovedMerchants(input).map(key => key.toBase58());

  it("accepts the default multiword name, including mixed case and addresses", () => {
    assert.deepEqual(keys("IBG Shop"), [merchants["IBG Shop"]]);
    assert.deepEqual(keys(` ibg shop , ${address}\n${address} ${address}`),
      [merchants["IBG Shop"], address, address, address]);
  });

  it("ignores empty entries and refuses invalid addresses", () => {
    assert.deepEqual(keys(" , \n "), []);
    assert.throws(() => keys("unknown merchant"));
  });
});
