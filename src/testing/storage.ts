import assert from "assert";
import vscode from "vscode";
import { TestSuite } from ".";
import IBMi from "../api/IBMi";
import { instance } from "../instantiate";

export const StorageSuite: TestSuite = {
  name: `Extension storage tests`,
  tests: [
    {
      name: "Authorized extensions", test: async () => {
        const storage = instance.getStorage();
        if(storage){ 
          const extension = vscode.extensions.getExtension("halcyontechltd.code-for-ibmi")!;          
          try{
            let auth = storage.getExtensionAuthorisation(extension.id);
            assert.strictEqual(undefined, auth, "Extension is already authorized");
            storage.grantExtensionAuthorisation(extension.id, extension.packageJSON.displayName || extension.id);
            
            auth = storage.getExtensionAuthorisation(extension.id);
            assert.ok(auth, "Authorisation not found");
            assert.strictEqual(new Date(auth.since).toDateString(), new Date().toDateString(), "Access date must be today");

            const lastAccess = auth.lastAccess;
            await new Promise(r => setTimeout(r, 100)); //Wait a bit
            auth = storage.getExtensionAuthorisation(extension.id);
            assert.ok(auth, "Authorisation not found");
            assert.notStrictEqual(lastAccess, auth.lastAccess, "Last access did not change")
          }
          finally{
            const auth = storage.getExtensionAuthorisation(extension.id);
            if(auth){
              storage.revokeExtensionAuthorisation(auth);
            }
          }
        }
        else{
          throw Error("Cannot run test: no storage")
        }
      }
    },
    {
      name: "Global message shown tracking", test: async () => {
        const testMessageId = `testGlobalMessageShown`;
        try {
          await IBMi.GlobalStorage.unmarkMessageAsShown(testMessageId);
          assert.strictEqual(IBMi.GlobalStorage.hasMessageBeenShown(testMessageId), false, "Message should not be marked as shown initially");

          await IBMi.GlobalStorage.markMessageAsShown(testMessageId);
          assert.strictEqual(IBMi.GlobalStorage.hasMessageBeenShown(testMessageId), true, "Message should be marked as shown");

          await IBMi.GlobalStorage.markMessageAsShown(testMessageId);
          assert.strictEqual(IBMi.GlobalStorage.hasMessageBeenShown(testMessageId), true, "Message should remain marked as shown");

          await IBMi.GlobalStorage.unmarkMessageAsShown(testMessageId);
          assert.strictEqual(IBMi.GlobalStorage.hasMessageBeenShown(testMessageId), false, "Message should be unmarked after unmarkMessageAsShown");
        }
        finally {
          await IBMi.GlobalStorage.unmarkMessageAsShown(testMessageId);
        }
      }
    }
  ]
}