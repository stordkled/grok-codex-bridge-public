# ハーネスの追加

Coreの変更は不要です。所有者が接続モジュールとharnesses.jsonの登録を追加します。
新しいproviderへの課金経路は別途実装・検証が必要です。新ハーネスが既存のDeepSeekゲートウェイを使う場合は共通予算をそのまま利用できます。

1. `adapters/_template/index.mjs`を`adapters/製品名/index.mjs`へコピーして、`createAdapter(config)`を実装します。
2. `probe()`で固定版と必須機能を確認します。未知の機能はunknown、未対応はunsupported。モデル推論・インストール・自動更新は行いません。
3. `open(context)`から`handle/startTurn/events/cancel/close`を持つ専用sessionを返します。ターン受付と完了を分け、eventsはEventQueueで正規化します。
4. 子プロセスにはworkerEnvironmentを使い、有料モデルにはcontext.gatewayのURLと一時tokenだけを渡します。実APIキーをハーネスへ渡しません。
5. `cancel/close`は所有プロセスの終了まで待ちます。共有サーバーや別案件を終了しません。入れ子の作業者は無効にします。
6. harnesses.jsonへharness、workerを追加し、必要ならroleのdefault/handoffを変更します。既存modelProfileを使えばモデルと予算は共有されます。
7. 契約テスト、実バイナリ＋ローカル模擬モデル、権限・停止・課金計測、実モデルdemoの順で検証してからenabledをtrueにします。
8. 実行中・停止未確認の案件がない状態でサービスを再起動します。

登録例（所有者の設定へ既存項目を残して追加）:

```json
{
  "harnesses": {
    "another": {
      "enabled": false,
      "module": "./adapters/another/index.mjs",
      "apiVersion": "bridge.harness/v1",
      "versionPin": "実際の--version出力",
      "runtime": { "executable": "C:/path/to/another.exe" }
    }
  },
  "workers": {
    "another-flash": { "harness": "another", "modelProfile": "deepseek-v41-flash" }
  }
}
```

ジョブのtask.workerには登録したworker IDを指定できます。モジュールのパス、モデル名、APIキー、任意のコマンドをジョブから登録することはできません。
既存の月5 USD、合計5枠、期限、独立テスト、Codexレビュー、統合、公開照合はCoreが担当します。

参照:

- `test/adapter-contract.test.mjs`: 実子プロセスを使うプロトコル契約テスト。
- `test/registry.test.mjs`: 新しい製品名の接続部をCore変更なしで登録。
- `test/plan-ipc.test.mjs`: 新規接続部を認証付きIPCから実行し、レビュー・統合・反映まで通す。
- `scripts/check-native-workers.mjs`: 実バイナリで許可と拒否の両方を確認。
- [共通契約](HARNESS_ADAPTERS.md)、[現在の検証状況](../IMPLEMENTATION_STATUS.md)。
