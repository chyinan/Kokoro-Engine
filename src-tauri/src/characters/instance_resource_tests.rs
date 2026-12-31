// pattern: Functional Core

use super::instance_resource::parse_instance_avatar_request;

#[test]
fn parses_direct_custom_scheme_avatar_request() {
    assert_eq!(
        parse_instance_avatar_request(Some("instance-1"), "/avatar.png"),
        Some(("instance-1".to_string(), "avatar.png".to_string()))
    );
}

#[test]
fn parses_windows_webview2_avatar_request() {
    assert_eq!(
        parse_instance_avatar_request(
            Some("character-instance-resource.localhost"),
            "/instance-1/avatar.png",
        ),
        Some(("instance-1".to_string(), "avatar.png".to_string()))
    );
}

#[test]
fn parses_wry_reverted_windows_avatar_request() {
    assert_eq!(
        parse_instance_avatar_request(Some("localhost"), "/instance-1/avatar.png"),
        Some(("instance-1".to_string(), "avatar.png".to_string()))
    );
}

#[test]
fn rejects_traversal_and_unknown_hosts() {
    assert_eq!(
        parse_instance_avatar_request(
            Some("character-instance-resource.localhost"),
            "/instance-1/%2e%2e/secret.png",
        ),
        None
    );
    assert_eq!(
        parse_instance_avatar_request(Some("other.localhost"), "/avatar.png"),
        None
    );
}

#[test]
fn template_avatar_route_preserves_identity_without_shadowing_instance_avatars() {
    use super::instance_resource::parse_template_avatar_request;
    assert_eq!(
        parse_template_avatar_request(Some("template-avatar"), "/spring/1.0.0"),
        Some(("spring", "1.0.0"))
    );
    for host in ["localhost", "character-instance-resource.localhost"] {
        assert_eq!(
            parse_template_avatar_request(Some(host), "/template-avatar/winter/1.0.0+build"),
            Some(("winter", "1.0.0+build"))
        );
    }
    assert!(parse_template_avatar_request(Some("template-avatar"), "/avatar.png").is_none());
    assert!(
        parse_template_avatar_request(Some("localhost"), "/template-avatar/avatar.png").is_none()
    );
    assert_eq!(
        parse_instance_avatar_request(Some("template-avatar"), "/avatar.png"),
        Some(("template-avatar".to_string(), "avatar.png".to_string()))
    );
}
