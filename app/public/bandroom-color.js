(() => {
  function createRenderer(canvas) {
    const gl = canvas.getContext('webgl',{alpha:false,antialias:false,depth:false,preserveDrawingBuffer:true});
    if (!gl) throw new Error('Dry video color controls require WebGL.');
    const program = gl.createProgram();

    function attachShader(type,source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader,source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        throw new Error('Could not initialize the dry video color controls.');
      }
      gl.attachShader(program,shader);
      gl.deleteShader(shader);
    }
    attachShader(gl.VERTEX_SHADER,`
      attribute vec2 position;
      varying vec2 uv;
      void main() {
        uv = vec2(position.x, -position.y) * 0.5 + 0.5;
        gl_Position = vec4(position, 0.0, 1.0);
      }
    `);
    attachShader(gl.FRAGMENT_SHADER,`
      precision highp float;
      varying vec2 uv;
      uniform sampler2D frame;
      uniform vec3 light;
      uniform vec4 grade;
      const vec3 luma = vec3(0.2126, 0.7152, 0.0722);
      void main() {
        vec3 color = texture2D(frame, uv).rgb;
        // Apply exposure and white balance in linear light.
        color = pow(pow(color, vec3(2.2)) * light, vec3(1.0 / 2.2));
        color = (color - 0.5) * grade.x + 0.5;
        float gray = dot(color, luma);
        // Rotate hue around the gray axis and preserve luminance.
        vec3 chroma = color - gray;
        vec3 rotated = chroma * grade.z + cross(vec3(0.577350269), chroma) * grade.w;
        color = vec3(gray) + grade.y * (rotated - dot(rotated, luma));
        gl_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
      }
    `);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
      throw new Error('Could not initialize the dry video color controls.');
    }
    gl.useProgram(program);
    const position = gl.getAttribLocation(program,'position');
    const light = gl.getUniformLocation(program,'light');
    const grade = gl.getUniformLocation(program,'grade');
    gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW);
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position,2,gl.FLOAT,false,0,0);
    gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);

    return (video,settings) => {
      if (gl.isContextLost()) throw new Error('The dry video color renderer lost its graphics connection.');
      const scale = Math.min(1,1920 / video.videoWidth,1080 / video.videoHeight);
      const width = Math.max(1,Math.round(video.videoWidth * scale));
      const height = Math.max(1,Math.round(video.videoHeight * scale));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      gl.viewport(0,0,width,height);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,video);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('Could not apply color to this video frame.');
      const temperature = settings.temperature / 100;
      const tint = settings.tint / 100;
      gl.uniform3f(light,
        2 ** (settings.exposure + .35 * temperature + .15 * tint),
        2 ** (settings.exposure - .25 * tint),
        2 ** (settings.exposure - .35 * temperature + .15 * tint));
      const angle = settings.hue * Math.PI / 180;
      gl.uniform4f(grade,1 + settings.contrast / 100,settings.saturation / 100,Math.cos(angle),Math.sin(angle));
      gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
      return canvas;
    };
  }
  globalThis.WorkshopDryColor = {createRenderer};
})();
