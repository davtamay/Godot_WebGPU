extends SceneTree
const Guard=preload("res://guard.gd")
const Dynamic=preload("res://compact_lods.gd")
const Prepacked=preload("res://packed_lods.gd")
func _initialize():
 var fixture=JSON.parse_string(FileAccess.get_file_as_string("res://test.json"))
 var record:Array=fixture.plan
 for i in 4:record[i]=int(record[i])
 var src={"format":34896613399,"primitive":Mesh.PRIMITIVE_TRIANGLES,"vertex_count":12,
          "vertex_data":fixture.vertex.hex_decode(),"attribute_data":fixture.attr.hex_decode(),
          "lods":[.03,fixture.lods[0].hex_decode(),.06,fixture.lods[1].hex_decode()]}
 var original=src.duplicate(true)
 var a=Dynamic.pack(src,[0,5])
 var b=Prepacked.pack(src,record)
 assert(a.vertex_count==76 and src==original and a==b)
 assert(Dynamic.pack(src,[-1,-1]).is_empty())
 assert(Dynamic.pack(src,[-1,32]).is_empty())
 var invalid=src.duplicate(true)
 invalid.lods[3].encode_u16(0,99)
 assert(Dynamic.pack(invalid,[0,5]).is_empty())
 assert(Prepacked.pack(invalid,record).is_empty())
 invalid=src.duplicate(true)
 invalid.vertex_data[5]=99
 assert(Prepacked.pack(invalid,record).is_empty())
 invalid=src.duplicate(true)
 invalid.attribute_data[0]=88
 assert(Prepacked.pack(invalid,record).is_empty())
 invalid=src.duplicate(true)
 invalid.skin_data=PackedByteArray()
 assert(Prepacked.pack(invalid,record).is_empty() and Dynamic.pack(invalid,[0,5]).is_empty())
 var plain=StandardMaterial3D.new()
 assert(Guard.eligible(plain,{}))
 plain.next_pass=StandardMaterial3D.new()
 assert(not Guard.eligible(plain,{}))
 var custom=ShaderMaterial.new()
 var shader=Shader.new()
 shader.code="shader_type spatial; void fragment(){ALBEDO = vec3(1.0);}"
 shader.take_over_path("res://synthetic.gdshader")
 custom.shader=shader
 var approved={"res://synthetic.gdshader":shader.code.sha256_text()}
 assert(not Guard.eligible(custom,{}))
 assert(Guard.eligible(custom,approved))
 shader.code="shader_type spatial; void vertex(){VERTEX.x += float(VERTEX_ID);}"
 assert(not Guard.eligible(custom,approved))
 print("PASS native dynamic and prepacked equality, pinned identity, material and byte guards")
 quit()
