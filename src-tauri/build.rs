fn main() {
    // Windows 主程序图标由 tauri-build 编译进 EXE，图标更新时需触发资源重编译。
    println!("cargo:rerun-if-changed=icons/icon.ico");

    // permissions/main.toml 的显式命令清单让自定义 command 进入应用 ACL。
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new()),
    )
    .expect("failed to build Tauri permissions")
}
