//! Newer SolidWorks versions store each custom property with more after its value
//! (<FPVals>…</FPVals>, IsEquation, TypeID). Each property must still be read on its own (seen in
//! a real assembly on Windows, 2026-12-14: the dialog showed raw XML for Version and no Revision).

use minivault_core::solidworks::parse_property_xml;

#[test]
fn properties_with_fpvals_are_read_one_by_one() {
    let xml = r#"<?xml version="1.0" encoding="UTF-8"?><Properties xmlns:vt="x"><propertySection name="UserDefinedProperties"><property name="Version" pid="3" IsEquation="False" TypeID="30"><vt:lpstr>–.10</vt:lpstr><FPVals><vt:lpstr>–.10</vt:lpstr></FPVals></property><property name="Revision" pid="4" IsEquation="False" TypeID="30"><vt:lpstr>A</vt:lpstr><FPVals><vt:lpstr>A</vt:lpstr></FPVals></property><property name="Beskrivning" pid="5"><vt:lpstr>Växel &amp; motor</vt:lpstr></property></propertySection></Properties>"#;
    let got = parse_property_xml(xml);
    assert_eq!(
        got,
        vec![
            ("Version".to_string(), "–.10".to_string()),
            ("Revision".to_string(), "A".to_string()),
            ("Beskrivning".to_string(), "Växel & motor".to_string()),
        ]
    );
}
