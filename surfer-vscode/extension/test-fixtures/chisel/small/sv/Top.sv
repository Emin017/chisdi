module Top(	// src/Top.scala:3:7
  input        clock,	// src/Top.scala:3:7
               reset,	// src/Top.scala:3:7
  input  [7:0] in_0_x,	// src/Top.scala:4:14
               in_0_y,	// src/Top.scala:4:14
               in_1_x,	// src/Top.scala:4:14
               in_1_y,	// src/Top.scala:4:14
  output [7:0] out	// src/Top.scala:5:15
);

  wire [7:0] in_0_x_0 = in_0_x;	// src/Top.scala:3:7
  wire [7:0] in_0_y_0 = in_0_y;	// src/Top.scala:3:7
  wire [7:0] in_1_x_0 = in_1_x;	// src/Top.scala:3:7
  wire [7:0] in_1_y_0 = in_1_y;	// src/Top.scala:3:7
  wire [7:0] w;	// src/Top.scala:10:15
  Adder add0 (	// src/Top.scala:7:20
    .clock (clock),
    .reset (reset),
    .io_a  (in_0_x_0),	// src/Top.scala:3:7
    .io_b  (in_1_y_0),	// src/Top.scala:3:7
    .out   (w)
  );	// src/Top.scala:7:20
  assign out = w;	// src/Top.scala:3:7, :10:15
endmodule

