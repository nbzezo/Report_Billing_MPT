//! Gắn biểu tượng favicon.ico vào exe (như icon= của bản PyInstaller). Ngoài Windows: không làm gì.
fn main() {
    println!("cargo:rerun-if-changed=app.rc");
    println!("cargo:rerun-if-changed=../../favicon.ico");
    embed_resource::compile("app.rc", embed_resource::NONE)
        .manifest_optional()
        .ok();
}
